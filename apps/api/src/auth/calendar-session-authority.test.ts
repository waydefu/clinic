import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication
} from '@nestjs/platform-fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OPERATIONAL_ROLES,
  UNAUTHENTICATED_GENERAL_LIMIT
} from '@beauessence/domain';
import { CALENDAR_PILOT_SESSIONS } from '../calendar/calendar-pilot.tokens.js';
import { CalendarPilotSessionController } from './calendar-pilot-session.controller.js';
import { AuthenticationRequiredError } from '../platform/errors/api-error.js';
import { ApiExceptionFilter } from '../platform/errors/api-exception.filter.js';
import { InMemoryDurableRateLimitStore } from '../platform/runtime/durable-rate-limit-store.js';
import {
  WP_B2_RATE_LIMITER,
  WpB2RateLimiter
} from '../platform/runtime/wp-b2-rate-limiter.js';
const UID = 'opaque_staff_fixture';
const context = {
  actorId: UID,
  actorRole: OPERATIONAL_ROLES[0],
  sessionId: 'opaque_session_fixture'
};
const limiter = () => ({
  authenticateAttempt: (_input: unknown, verify: () => Promise<unknown>) =>
    verify(),
  assertUnauthenticatedIp: vi.fn(async () => {}),
  assertIdentifiedWrite: vi.fn(async () => {})
});
describe('controller-owned authenticated principal and issuance quotas', () => {
  it('only returns server identity after cookie and CSRF gates', async () => {
    const sessions = {
      authenticate: vi.fn(async () => Promise.resolve(context)),
      assertCsrf: vi.fn(async () => {})
    };
    const controller = new CalendarPilotSessionController(
      sessions as never,
      limiter() as never
    );
    await expect(
      controller.me('__session=opaque_cookie_fixture', 'opaque_csrf_fixture', {
        headers: { cookie: '__session=opaque_cookie_fixture' }
      })
    ).resolves.toEqual({ actorId: UID, actorRole: context.actorRole });
    expect(sessions.authenticate).toHaveBeenCalledWith('opaque_cookie_fixture');
    expect(sessions.assertCsrf).toHaveBeenCalledWith(
      context.sessionId,
      'opaque_csrf_fixture'
    );
  });
  it.each([undefined, '', 'other=opaque_cookie'])(
    'denies absent cookie before principal read (%s)',
    async (cookie) => {
      const sessions = { authenticate: vi.fn() };
      await expect(
        new CalendarPilotSessionController(
          sessions as never,
          limiter() as never
        ).me(cookie, 'opaque_csrf_fixture', { headers: { cookie } })
      ).rejects.toBeInstanceOf(AuthenticationRequiredError);
      expect(sessions.authenticate).not.toHaveBeenCalled();
    }
  );
  it('denies invalid CSRF without returning identity', async () => {
    const sessions = {
      authenticate: vi.fn(async () => Promise.resolve(context)),
      assertCsrf: vi.fn(async () => {
        return Promise.reject(new AuthenticationRequiredError());
      })
    };
    await expect(
      new CalendarPilotSessionController(
        sessions as never,
        limiter() as never
      ).me('__session=opaque_cookie_fixture', 'opaque_wrong_fixture', {
        headers: { cookie: '__session=opaque_cookie_fixture' }
      })
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
  });
  it('binds the account quota to the verified service callback, not body identity', async () => {
    const limits = limiter();
    const sessions = {
      create: vi.fn(
        async (
          _token: unknown,
          _now: unknown,
          beforeIssue: (uid: string) => Promise<void>
        ) => {
          await beforeIssue(UID);
          return {
            cookieValue: 'opaque_cookie',
            cookieMaxAgeSeconds: 60,
            csrfToken: 'opaque_csrf',
            authentication: context
          };
        }
      )
    };
    await new CalendarPilotSessionController(
      sessions as never,
      limits as never
    ).create(
      { idToken: 'x'.repeat(100) },
      { header: vi.fn() },
      { ip: '192.0.2.1', headers: { 'content-type': 'application/json' } }
    );
    expect(limits.assertIdentifiedWrite).toHaveBeenCalledWith(UID);
  });
});

describe('POST /v1/calendar-session over HTTP', () => {
  const url = '/v1/calendar-session';
  const VALID = 'valid-'.repeat(20);
  const IP_QUOTA = 'unauthenticated_general:ip:127.0.0.1';
  let app: NestFastifyApplication | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function boot() {
    const counts = new Map<string, { count: number }>();
    const limits = new WpB2RateLimiter(
      new InMemoryDurableRateLimitStore(counts as never),
      { now: () => 1000 }
    );
    const create = vi.fn((idToken: string) =>
      idToken === VALID
        ? Promise.resolve({
            cookieValue: 'opaque_cookie',
            cookieMaxAgeSeconds: 60,
            csrfToken: 'opaque_csrf',
            authentication: context
          })
        : Promise.reject(new AuthenticationRequiredError())
    );
    @Module({
      controllers: [CalendarPilotSessionController],
      providers: [
        { provide: CALENDAR_PILOT_SESSIONS, useValue: { create } },
        { provide: WP_B2_RATE_LIMITER, useValue: limits },
        { provide: APP_FILTER, useClass: ApiExceptionFilter }
      ]
    })
    class Harness {}
    app = await NestFactory.create<NestFastifyApplication>(
      Harness,
      new FastifyAdapter({ logger: false }),
      { logger: false, abortOnError: false }
    );
    app.setGlobalPrefix('v1');
    await app.init();
    const send = (contentType: string, payload: string) =>
      app!.inject({
        method: 'POST',
        url,
        headers: { 'content-type': contentType },
        payload
      });
    return {
      counts,
      create,
      limits,
      send,
      signIn: (idToken: string) =>
        send('application/json', JSON.stringify({ idToken }))
    };
  }

  it('charges the shared IP quota for a failed sign-in and not for a successful one', async () => {
    const run = await boot();
    expect((await run.signIn(VALID)).statusCode).toBe(201);
    expect(run.counts.get(IP_QUOTA)).toBeUndefined();
    expect((await run.signIn('invalid-'.repeat(20))).statusCode).toBe(401);
    expect(run.counts.get(IP_QUOTA)?.count).toBe(1);
  });

  it('still signs in a valid credential after the shared IP quota is used up, and refuses an invalid one', async () => {
    const run = await boot();
    for (let i = 0; i < UNAUTHENTICATED_GENERAL_LIMIT; i += 1)
      expect((await run.signIn(`invalid-${i}-`.repeat(20))).statusCode).toBe(
        401
      );
    const refused = await run.signIn('invalid-again-'.repeat(20));
    expect(refused.statusCode).toBe(429);
    expect(refused.headers['retry-after']).toBeDefined();
    expect(refused.headers['set-cookie']).toBeUndefined();
    const accepted = await run.signIn(VALID);
    expect(accepted.statusCode).toBe(201);
    expect(accepted.headers['set-cookie']).toContain('__session=opaque_cookie');
  });

  it('accepts JSON with a charset parameter', async () => {
    const run = await boot();
    const body = JSON.stringify({ idToken: VALID });
    const response = await run.send('Application/JSON; charset=utf-8', body);
    expect(response.statusCode).toBe(201);
  });

  it.each([
    ['application/x-www-form-urlencoded', `idToken=${VALID}`],
    ['text/plain', JSON.stringify({ idToken: VALID })]
  ])('refuses a %s body as invalid input', async (contentType, payload) => {
    const run = await boot();
    const response = await run.send(contentType, payload);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: { code: 'VALIDATION_FAILED' }
    });
    expect(run.create).not.toHaveBeenCalled();
  });

  // Fastify refuses these before the route runs.
  it.each([
    ['a multipart/form-data', 'multipart/form-data; boundary=x', VALID],
    ['an application/jsonp', 'application/jsonp', VALID],
    ['an oversized', 'application/json', 'x'.repeat(1_100_000)]
  ])(
    'refuses %s body as invalid input before sign-in',
    async (_label, contentType, idToken) => {
      const run = await boot();
      const response = await run.send(contentType, JSON.stringify({ idToken }));
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        error: { code: 'VALIDATION_FAILED' }
      });
      expect(response.headers['set-cookie']).toBeUndefined();
      expect(run.create).not.toHaveBeenCalled();
    }
  );
});
