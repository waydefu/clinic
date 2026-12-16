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
import { ApiExceptionFilter } from '../platform/errors/api-exception.filter.js';
import { InMemoryDurableRateLimitStore } from '../platform/runtime/durable-rate-limit-store.js';
import {
  WP_B2_RATE_LIMITER,
  WpB2RateLimiter
} from '../platform/runtime/wp-b2-rate-limiter.js';
import { BusinessTerminationController } from './business-termination.controller.js';
import { BUSINESS_TERMINATION_APPLICATION } from './business-delivery.tokens.js';

const TERMINATION_ID = `term_${'a'.repeat(40)}`;
const ROW = {
  terminationId: TERMINATION_ID,
  state: 'termination_pending',
  noticeDate: '2030-10-20',
  noticeDueAt: '2030-11-19T04:00:00.000Z'
};
const list = vi.fn((..._args: unknown[]) =>
  Promise.resolve({ terminations: [ROW] as unknown[] })
);

@Module({
  controllers: [BusinessTerminationController],
  providers: [
    CalendarPilotSessionGuard,
    {
      provide: CALENDAR_PILOT_SESSIONS,
      useValue: {
        authenticate: () =>
          Promise.resolve({
            actorId: 'opaque_staff',
            actorRole: OPERATIONAL_ROLES[0],
            sessionId: 'opaque_session'
          }),
        assertCsrf: async () => {}
      }
    },
    {
      provide: WP_B2_RATE_LIMITER,
      useValue: new WpB2RateLimiter(new InMemoryDurableRateLimitStore(), {
        now: () => 1000
      })
    },
    { provide: BUSINESS_TERMINATION_APPLICATION, useValue: { list } },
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

describe('termination list response admission', () => {
  const request = {
    method: 'GET' as const,
    url: '/v1/business-delivery/terminations',
    headers: {
      cookie: '__session=synthetic-session',
      'x-csrf-token': 'synthetic-csrf'
    }
  };

  it('serves a list that matches the response contract', async () => {
    const response = await app.inject(request);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ terminations: [ROW] });
  });

  it('refuses a list row carrying an unexpected field', async () => {
    list.mockResolvedValueOnce({
      terminations: [{ ...ROW, receipts: [] }]
    });
    const response = await app.inject(request);
    expect(response.statusCode).toBe(500);
  });
});
