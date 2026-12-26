import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication
} from '@nestjs/platform-fastify';
import { IDENTIFIED_WRITE_LIMIT, OPERATIONAL_ROLES } from '@beauessence/domain';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { CalendarPilotSessionGuard } from '../auth/calendar-pilot.guard.js';
import { CALENDAR_PILOT_SESSIONS } from '../calendar/calendar-pilot.tokens.js';
import {
  AuthenticationRequiredError,
  AuthorizationDeniedError
} from '../platform/errors/api-error.js';
import {
  DENIED_AUTHORIZATION_AUDIT,
  InMemoryDeniedAccessAuditSink
} from '../platform/authorization/denied-access-audit.port.js';
import {
  WP_B2_RATE_LIMITER,
  WpB2RateLimiter
} from '../platform/runtime/wp-b2-rate-limiter.js';
import { InMemoryDurableRateLimitStore } from '../platform/runtime/durable-rate-limit-store.js';
import { ApiExceptionFilter } from '../platform/errors/api-exception.filter.js';
import { BusinessDeliveryController } from './business-delivery.controller.js';
import { BusinessExportController } from './business-export.controller.js';
import { BusinessRetentionController } from './business-retention.controller.js';
import { BusinessTerminationController } from './business-termination.controller.js';
import {
  BUSINESS_DELIVERY_APPLICATION,
  BUSINESS_EXPORT_APPLICATION,
  BUSINESS_RETENTION_APPLICATION,
  BUSINESS_TERMINATION_APPLICATION
} from './business-delivery.tokens.js';

const denials = new InMemoryDeniedAccessAuditSink();
const actor = { actorId: 'opaque_staff', actorRole: OPERATIONAL_ROLES[0] };
const authenticate = vi.fn(() =>
  Promise.resolve({ ...actor, sessionId: 'opaque_session' })
);
const assertCsrf = vi.fn(async () => {});
const action = vi.fn((..._args: unknown[]) => Promise.resolve({ ok: true }));

const SHA = 'a'.repeat(64);
const MILESTONES = {
  policyVersion: 'BD-POLICY-2026-09-29',
  scope: 'internal_synthetic',
  revision: 0,
  trial: { status: 'not_started' },
  formalLaunch: { status: 'awaiting_acknowledgement' },
  formalOperation: { status: 'not_started' },
  finalPayment: { status: 'blocked' },
  maintenance: { status: 'not_started' }
};
const EXPORT_JOB = {
  exportId: 'exp_synthetic_01',
  status: 'ready',
  format: 'csv',
  from: '2030-10-01',
  to: '2030-10-31',
  rowCount: 3,
  byteLength: 120,
  sha256: SHA,
  createdAt: '2030-11-01T00:00:00.000Z',
  downloadExpiresAt: '2030-11-02T00:00:00.000Z',
  downloadsRemaining: 2,
  purgeAt: '2030-11-08T00:00:00.000Z'
};
const TERMINATION = {
  terminationId: 'term_synthetic_01',
  state: 'termination_pending',
  noticeDate: '2030-11-01',
  noticeStartedAt: '2030-11-01T00:00:00.000Z',
  noticeDueAt: '2030-12-01T00:00:00.000Z',
  controlledRetentionUntil: null,
  version: 1,
  receipts: [],
  closeReadiness: { ready: false, missingSteps: ['data_return'] }
};
const RESPONSE_BY_URL: Record<string, unknown> = {
  '/v1/business-delivery/milestones': MILESTONES,
  '/v1/business-delivery/exports/synthetic': EXPORT_JOB,
  '/v1/business-delivery/retention/identity-candidates': {
    patientId: 'patient_synthetic_01',
    candidates: []
  },
  '/v1/business-delivery/terminations/synthetic': TERMINATION
};

@Module({
  controllers: [
    BusinessDeliveryController,
    BusinessExportController,
    BusinessRetentionController,
    BusinessTerminationController
  ],
  providers: [
    CalendarPilotSessionGuard,
    { provide: DENIED_AUTHORIZATION_AUDIT, useValue: denials },
    {
      provide: WP_B2_RATE_LIMITER,
      useValue: new WpB2RateLimiter(new InMemoryDurableRateLimitStore())
    },
    {
      provide: CALENDAR_PILOT_SESSIONS,
      useValue: { authenticate, assertCsrf }
    },
    {
      provide: BUSINESS_DELIVERY_APPLICATION,
      useValue: { milestones: action, acknowledge: action }
    },
    { provide: BUSINESS_EXPORT_APPLICATION, useValue: { get: action } },
    {
      provide: BUSINESS_RETENTION_APPLICATION,
      useValue: { identityCandidates: action }
    },
    { provide: BUSINESS_TERMINATION_APPLICATION, useValue: { get: action } },
    { provide: APP_FILTER, useClass: ApiExceptionFilter }
  ]
})
class Harness {}

let app: NestFastifyApplication;

beforeAll(async () => {
  app = await NestFactory.create<NestFastifyApplication>(
    Harness,
    new FastifyAdapter({ logger: false }),
    { logger: false, abortOnError: false }
  );
  app.setGlobalPrefix('v1');
  await app.init();
});

afterAll(async () => {
  await app?.close();
});

const headers = { cookie: '__session=synthetic-session' };

describe('business routes require an authenticated session', () => {
  it.each([
    '/v1/business-delivery/milestones',
    '/v1/business-delivery/exports/synthetic',
    '/v1/business-delivery/retention/identity-candidates',
    '/v1/business-delivery/terminations/synthetic'
  ])(
    'passes the verified actor to %s and rejects a failed session',
    async (url: string) => {
      action.mockClear();
      authenticate.mockClear();
      action.mockResolvedValueOnce(RESPONSE_BY_URL[url]);
      const allowed = await app.inject({ method: 'GET', url, headers });
      expect(allowed.statusCode).toBe(200);
      expect(authenticate).toHaveBeenCalledWith('synthetic-session');
      expect(action).toHaveBeenCalledOnce();
      expect(action.mock.calls[0]).toContainEqual(actor);

      action.mockClear();
      authenticate.mockRejectedValueOnce(new AuthenticationRequiredError());
      const denied = await app.inject({ method: 'GET', url, headers });
      expect(denied.statusCode).toBe(401);
      expect(action).not.toHaveBeenCalled();
    }
  );

  it('requires CSRF before a business write reaches its service', async () => {
    const url = '/v1/business-delivery/milestones/synthetic/acknowledgements';
    const headers = { cookie: '__session=synthetic-write-session' };
    action.mockClear();
    const denied = await app.inject({
      method: 'POST',
      url,
      headers,
      payload: {}
    });
    expect(denied.statusCode).toBe(401);
    expect(action).not.toHaveBeenCalled();

    action.mockResolvedValueOnce({
      milestoneId: 'formal_launch',
      revision: 1,
      replayed: false
    });
    const allowed = await app.inject({
      method: 'POST',
      url,
      headers: { ...headers, 'x-csrf-token': 'synthetic-csrf' },
      payload: {}
    });
    expect(allowed.statusCode).toBe(201);
    expect(assertCsrf).toHaveBeenCalledWith('opaque_session', 'synthetic-csrf');
    expect(action.mock.calls[0]).toContainEqual(actor);

    action.mockClear();
    assertCsrf.mockRejectedValueOnce(new AuthenticationRequiredError());
    const invalid = await app.inject({
      method: 'POST',
      url,
      headers: { ...headers, 'x-csrf-token': 'invalid-csrf' },
      payload: {}
    });
    expect(invalid.statusCode).toBe(401);
    expect(assertCsrf).toHaveBeenCalledWith('opaque_session', 'invalid-csrf');
    expect(action).not.toHaveBeenCalled();
  });

  it('refuses the 31st write by one account within a minute, and still reads', async () => {
    const writer = { actorId: 'opaque_writer', actorRole: actor.actorRole };
    const url = '/v1/business-delivery/milestones/synthetic/acknowledgements';
    const send = (method: 'GET' | 'POST', target: string) => {
      authenticate.mockResolvedValueOnce({
        ...writer,
        sessionId: 'opaque_session'
      });
      return app.inject({
        method,
        url: target,
        headers: {
          cookie: '__session=synthetic-writer-session',
          'x-csrf-token': 'synthetic-csrf'
        },
        ...(method === 'POST' ? { payload: {} } : {})
      });
    };
    action.mockClear();
    for (let i = 0; i < IDENTIFIED_WRITE_LIMIT; i += 1) {
      action.mockResolvedValueOnce({
        milestoneId: 'formal_launch',
        revision: 1,
        replayed: false
      });
      expect((await send('POST', url)).statusCode).toBe(201);
    }
    const refused = await send('POST', url);
    expect(refused.statusCode).toBe(429);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect(action).toHaveBeenCalledTimes(IDENTIFIED_WRITE_LIMIT);

    action.mockResolvedValueOnce(MILESTONES);
    const read = await send('GET', '/v1/business-delivery/milestones');
    expect(read.statusCode).toBe(200);
  });

  it('preserves the verified actor for the denial audit while invalid credentials remain anonymous', async () => {
    const url = '/v1/business-delivery/milestones';
    const headers = { cookie: '__session=synthetic-audit-session' };
    action.mockRejectedValueOnce(new AuthorizationDeniedError());
    const denied = await app.inject({ method: 'GET', url, headers });
    expect(denied.statusCode).toBe(403);
    expect(denials.list().at(-1)).toMatchObject({
      actorId: actor.actorId,
      actorType: actor.actorRole
    });
    action.mockClear();
    const mixed = await app.inject({
      method: 'GET',
      url,
      headers: { ...headers, authorization: 'Bearer synthetic' }
    });
    expect(mixed.statusCode).toBe(401);
    expect(action).not.toHaveBeenCalled();
    expect(denials.list().at(-1)).toMatchObject({
      actorId: 'anonymous',
      actorType: 'unauthenticated'
    });
  });

  it('answers 500 without payload or issue text when the application returns an extra field (H1-6)', async () => {
    const url = '/v1/business-delivery/exports/synthetic';
    action.mockClear();
    action.mockResolvedValueOnce({
      ...EXPORT_JOB,
      patientName: 'synthetic-private-value'
    });
    const response = await app.inject({ method: 'GET', url, headers });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain('synthetic-private-value');
    expect(response.body).not.toContain('patientName');
    expect(response.body).not.toContain('unrecognized');
  });
});
