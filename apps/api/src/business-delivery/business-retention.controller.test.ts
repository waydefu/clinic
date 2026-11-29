import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication
} from '@nestjs/platform-fastify';
import { OPERATIONAL_ROLES } from '@beauessence/domain';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { CalendarPilotSessionGuard } from '../auth/calendar-pilot.guard.js';
import { CALENDAR_PILOT_SESSIONS } from '../calendar/calendar-pilot.tokens.js';
import { AuthenticationRequiredError } from '../platform/errors/api-error.js';
import { ApiExceptionFilter } from '../platform/errors/api-exception.filter.js';
import { InMemoryDurableRateLimitStore } from '../platform/runtime/durable-rate-limit-store.js';
import {
  WP_B2_RATE_LIMITER,
  WpB2RateLimiter
} from '../platform/runtime/wp-b2-rate-limiter.js';
import { BusinessRetentionController } from './business-retention.controller.js';
import { BUSINESS_RETENTION_APPLICATION } from './business-delivery.tokens.js';

const actor = { actorId: 'opaque_staff', actorRole: OPERATIONAL_ROLES[0] };
const authenticate = vi.fn(() =>
  Promise.resolve({ ...actor, sessionId: 'opaque_session' })
);
const assertCsrf = vi.fn(async () => {});
const searchPatients = vi.fn((..._args: unknown[]) =>
  Promise.resolve({ patients: [] })
);

@Module({
  controllers: [BusinessRetentionController],
  providers: [
    CalendarPilotSessionGuard,
    {
      provide: CALENDAR_PILOT_SESSIONS,
      useValue: { authenticate, assertCsrf }
    },
    {
      provide: WP_B2_RATE_LIMITER,
      useValue: new WpB2RateLimiter(new InMemoryDurableRateLimitStore(), {
        now: () => 1000
      })
    },
    { provide: BUSINESS_RETENTION_APPLICATION, useValue: { searchPatients } },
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

describe('patient search privacy boundary', () => {
  it('does not accept a GET query URL; accepts only session/CSRF-protected POST body', async () => {
    const url = '/v1/business-delivery/retention/patient-search';
    const headers = { cookie: '__session=synthetic-session' };
    const payload = { q: 'synthetic-search' };
    searchPatients.mockClear();

    const legacy = await app.inject({
      method: 'GET',
      url: url + '?q=synthetic-search',
      headers
    });
    expect(legacy.statusCode).toBe(404);
    expect(searchPatients).not.toHaveBeenCalled();

    const missing = await app.inject({ method: 'POST', url, headers, payload });
    expect(missing.statusCode).toBe(401);
    expect(searchPatients).not.toHaveBeenCalled();

    assertCsrf.mockRejectedValueOnce(new AuthenticationRequiredError());
    const invalid = await app.inject({
      method: 'POST',
      url,
      headers: { ...headers, 'x-csrf-token': 'invalid-csrf' },
      payload
    });
    expect(invalid.statusCode).toBe(401);
    expect(searchPatients).not.toHaveBeenCalled();

    const allowed = await app.inject({
      method: 'POST',
      url,
      headers: { ...headers, 'x-csrf-token': 'synthetic-csrf' },
      payload
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toEqual({ patients: [] });
    expect(assertCsrf).toHaveBeenCalledWith('opaque_session', 'synthetic-csrf');
    expect(authenticate).toHaveBeenCalledWith('synthetic-session');
    expect(searchPatients).toHaveBeenCalledExactlyOnceWith(payload, actor);
  });
});
