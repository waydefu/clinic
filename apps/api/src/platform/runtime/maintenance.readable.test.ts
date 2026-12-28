import 'reflect-metadata';

import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Controller,
  Delete,
  Get,
  Module,
  Patch,
  Post,
  Put,
  Req
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD, NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication
} from '@nestjs/platform-fastify';
import { SharedMaintenanceControl } from '@beauessence/domain/maintenance-control.node';

import { AnnouncementController } from '../../announcement/announcement.controller.js';
import { AppointmentController } from '../../appointments/appointment.controller.js';
import { CalendarPilotSessionController } from '../../auth/calendar-pilot-session.controller.js';
import { CALENDAR_PILOT_SESSIONS } from '../../calendar/calendar-pilot.tokens.js';
import { ConsultantController } from '../../consultants/consultant.controller.js';
import { ContactController } from '../../contacts/contact.controller.js';
import { ScheduleController } from '../../schedule/schedule.controller.js';
import { ApiExceptionFilter } from '../errors/api-exception.filter.js';
import {
  ControlledMaintenanceGate,
  MAINTENANCE_GATE
} from './maintenance-gate.js';
import { WP_B2_RATE_LIMITER } from './wp-b2-rate-limiter.js';
import {
  assertStaffWhilePaused,
  isReadableDuringMaintenance,
  isSignOutDuringMaintenance,
  MaintenanceGuard,
  ReadableDuringMaintenance
} from './maintenance.guard.js';

const api = (path: string): string =>
  readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

const NOW = '2026-12-17T00:00:00Z';
const LATER = '2026-12-17T01:00:00Z';
const OPEN = { underMaintenance: false, expiresAtUtc: LATER };
const PAUSED = { underMaintenance: true, expiresAtUtc: LATER };

describe('staff reads while the booking page is paused', () => {
  let app: NestFastifyApplication | undefined;
  let handlerCalls = 0;
  afterEach(async () => {
    await app?.close();
    app = undefined;
    handlerCalls = 0;
  });

  async function boot(read: () => Promise<unknown>) {
    const control = new SharedMaintenanceControl(read, () => NOW);
    @Controller('fixture')
    class FixtureController {
      @Get('marked') @ReadableDuringMaintenance() public marked() {
        handlerCalls += 1;
        return { ok: true };
      }
      // Reachable by customers too: the handler refuses them while paused.
      @Get('shared') @ReadableDuringMaintenance() public shared(
        @Req() request: { headers: Record<string, string> }
      ) {
        const role = request.headers['x-fixture-role'] ?? 'patient';
        assertStaffWhilePaused(request, {
          actorId: 'actor_fixture',
          actorRole: role
        });
        handlerCalls += 1;
        return { ok: true };
      }
      @Get('unmarked') public unmarked() {
        handlerCalls += 1;
        return { ok: true };
      }
      @Post('write') public post() {
        handlerCalls += 1;
        return { ok: true };
      }
      @Put('write') public put() {
        handlerCalls += 1;
        return { ok: true };
      }
      @Patch('write') public patch() {
        handlerCalls += 1;
        return { ok: true };
      }
      @Delete('write') public remove() {
        handlerCalls += 1;
        return { ok: true };
      }
    }
    const { Module } = await import('@nestjs/common');
    @Module({
      controllers: [FixtureController],
      providers: [
        {
          provide: MAINTENANCE_GATE,
          useValue: new ControlledMaintenanceGate(control)
        },
        { provide: APP_GUARD, useClass: MaintenanceGuard },
        { provide: APP_FILTER, useClass: ApiExceptionFilter }
      ]
    })
    class Harness {}
    const instance = await NestFactory.create<NestFastifyApplication>(
      Harness,
      new FastifyAdapter({ logger: false }),
      { logger: false }
    );
    app = instance;
    instance.setGlobalPrefix('v1');
    await instance.init();
    await instance.getHttpAdapter().getInstance().ready();
    return instance;
  }

  it('serves a marked GET with the pause header and keeps every write at 503', async () => {
    const instance = await boot(() => Promise.resolve(PAUSED));
    const read = await instance.inject({
      method: 'GET',
      url: '/v1/fixture/marked'
    });
    expect(read.statusCode).toBe(200);
    expect(read.headers['x-clinic-maintenance']).toBe('on');
    expect(read.headers['cache-control']).toBe('private, no-store');
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      const response = await instance.inject({
        method,
        url: '/v1/fixture/write'
      });
      expect(response.statusCode).toBe(503);
      // Said only when nothing was done: the handler was never reached.
      expect(response.headers['x-clinic-maintenance']).toBe('on');
    }
    expect(handlerCalls).toBe(1);
  });

  it('keeps an unmarked GET and a HEAD closed while paused', async () => {
    const instance = await boot(() => Promise.resolve(PAUSED));
    for (const [method, url] of [
      ['GET', '/v1/fixture/unmarked'],
      ['HEAD', '/v1/fixture/marked']
    ] as const) {
      const response = await instance.inject({ method, url });
      expect(response.statusCode).toBe(503);
    }
    expect(handlerCalls).toBe(0);
  });

  // OWNER-ANSWERS-2026-12-28：說清楚是暫停、什麼都沒送出，並給診所電話。
  it('says that the page is paused, and only for an explicit pause', async () => {
    const send = async (read: () => Promise<unknown>) => {
      const instance = await boot(read);
      const { statusCode, body, headers } = await instance.inject({
        method: 'POST',
        url: '/v1/fixture/write'
      });
      const { error } = JSON.parse(body) as {
        error: { code: string; message: string };
      };
      return [
        statusCode,
        error.code,
        error.message,
        headers['x-clinic-maintenance']
      ];
    };
    expect(await send(() => Promise.resolve(PAUSED))).toEqual([
      503,
      'SERVICE_UNAVAILABLE',
      '目前暫停線上預約，請來電 02-2577-1314。',
      'on'
    ]);
    // Not known to be paused: nobody may be told that it is.
    for (const read of [
      () => Promise.reject(new Error('synthetic failure')),
      () => Promise.resolve(undefined),
      () => Promise.resolve({ underMaintenance: true })
    ])
      expect(await send(read)).toEqual([
        503,
        'SERVICE_UNAVAILABLE',
        '服務暫時無法使用，請稍後再試。',
        undefined
      ]);
    expect(handlerCalls).toBe(0);
  });

  it('adds no header when the page is open', async () => {
    const instance = await boot(() => Promise.resolve(OPEN));
    const response = await instance.inject({
      method: 'GET',
      url: '/v1/fixture/marked'
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['x-clinic-maintenance']).toBeUndefined();
    expect(
      (await instance.inject({ method: 'POST', url: '/v1/fixture/write' }))
        .statusCode
    ).toBe(201);
  });

  it('refuses a customer on a marked handler while paused, not when open', async () => {
    const paused = await boot(() => Promise.resolve(PAUSED));
    const staff = await paused.inject({
      method: 'GET',
      url: '/v1/fixture/shared',
      headers: { 'x-fixture-role': 'front_desk' }
    });
    expect(staff.statusCode).toBe(200);
    for (const role of [
      'patient',
      'consultant',
      'service_account',
      'unknown_role'
    ]) {
      const response = await paused.inject({
        method: 'GET',
        url: '/v1/fixture/shared',
        headers: { 'x-fixture-role': role }
      });
      expect(response.statusCode).toBe(503);
      expect(response.body).toContain('目前暫停線上預約');
    }
    expect(handlerCalls).toBe(1);
  });

  it.each([
    ['a failed read', () => Promise.reject(new Error('synthetic failure'))],
    ['a missing document', () => Promise.resolve(undefined)],
    ['null', () => Promise.resolve(null)],
    ['a bare boolean', () => Promise.resolve(true)],
    [
      'a pause without a time',
      () => Promise.resolve({ underMaintenance: true })
    ],
    [
      'an open window that has ended',
      () => Promise.resolve({ underMaintenance: false, expiresAtUtc: NOW })
    ]
  ])(
    'fails closed on a marked GET when the control is %s',
    async (_n, read) => {
      const instance = await boot(read);
      const response = await instance.inject({
        method: 'GET',
        url: '/v1/fixture/marked'
      });
      expect(response.statusCode).toBe(503);
      expect(response.headers['x-clinic-maintenance']).toBeUndefined();
      expect(response.body).not.toContain('synthetic failure');
      expect(handlerCalls).toBe(0);
    }
  );
});

// Staff may read lists while the page is paused, so the same staff must be able
// to end that session in the same state: a sign-out that answers 503 until the
// pause ends leaves the screen asking them to retry (OWNER-ANSWERS-2026-12-17).
describe('staff sign-out while the booking page is paused', () => {
  let app: NestFastifyApplication | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function boot(read: () => Promise<unknown>) {
    const control = new SharedMaintenanceControl(read, () => NOW);
    const revoke = vi.fn(async () => {});
    @Module({
      controllers: [CalendarPilotSessionController],
      providers: [
        { provide: CALENDAR_PILOT_SESSIONS, useValue: { revoke } },
        { provide: WP_B2_RATE_LIMITER, useValue: {} },
        {
          provide: MAINTENANCE_GATE,
          useValue: new ControlledMaintenanceGate(control)
        },
        { provide: APP_GUARD, useClass: MaintenanceGuard },
        { provide: APP_FILTER, useClass: ApiExceptionFilter }
      ]
    })
    class Harness {}
    const instance = await NestFactory.create<NestFastifyApplication>(
      Harness,
      new FastifyAdapter({ logger: false }),
      { logger: false }
    );
    app = instance;
    instance.setGlobalPrefix('v1');
    await instance.init();
    await instance.getHttpAdapter().getInstance().ready();
    const signOut = () =>
      instance.inject({
        method: 'DELETE',
        url: '/v1/calendar-session',
        headers: { cookie: '__session=opaque_cookie_fixture' }
      });
    return { revoke, signOut };
  }

  it.each([
    ['paused', PAUSED],
    ['open', OPEN]
  ])('ends the session and clears the cookie when %s', async (_name, state) => {
    const { revoke, signOut } = await boot(() => Promise.resolve(state));
    const response = await signOut();
    expect(response.statusCode).toBe(200);
    expect(revoke).toHaveBeenCalledWith('opaque_cookie_fixture');
    expect(String(response.headers['set-cookie'])).toContain('Max-Age=0');
    expect(response.headers['x-clinic-maintenance']).toBeUndefined();
  });

  it('stays at 503 when the pause setting cannot be read, as the reads do', async () => {
    const { revoke, signOut } = await boot(() =>
      Promise.reject(new Error('synthetic failure'))
    );
    const response = await signOut();
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain('synthetic failure');
    expect(revoke).not.toHaveBeenCalled();
  });
});

describe('which real handlers are readable during a pause', () => {
  const marked = (controller: { prototype: object }): string[] =>
    Object.getOwnPropertyNames(controller.prototype)
      .filter((name) => name !== 'constructor')
      .filter((name) =>
        isReadableDuringMaintenance(
          (controller.prototype as Record<string, object>)[name] as object
        )
      )
      .sort();

  it('marks only the staff reads, never a write or a customer route', () => {
    expect(marked(AppointmentController)).toEqual(['get', 'list']);
    expect(marked(ContactController)).toEqual(['list']);
    expect(marked(ConsultantController)).toEqual(['list']);
    // `GET schedule` only: slots is the customer's own read.
    expect(marked(ScheduleController)).toEqual(['read']);
    // The draft only: the published words are the customer's own read.
    expect(marked(AnnouncementController)).toEqual(['readDraft']);
    expect(marked(CalendarPilotSessionController)).toEqual([
      'clientConfig',
      'me'
    ]);
  });

  it('lets only the staff sign-out end a session during a pause', () => {
    const signOut = Object.getOwnPropertyNames(
      CalendarPilotSessionController.prototype
    ).filter((name) =>
      isSignOutDuringMaintenance(
        (CalendarPilotSessionController.prototype as Record<string, object>)[
          name
        ] as object
      )
    );
    expect(signOut).toEqual(['destroy']);
    const root = new URL('../../', import.meta.url);
    const carriers = (readdirSync(root, { recursive: true }) as string[])
      .filter((path) => path.endsWith('.ts') && !path.endsWith('.test.ts'))
      .filter((path) =>
        readFileSync(new URL(path, root), 'utf8').includes(
          '@SignOutDuringMaintenance()'
        )
      );
    expect(carriers).toEqual(['auth/calendar-pilot-session.controller.ts']);
  });

  it.each([
    'appointments/appointment.controller.ts',
    'contacts/contact.controller.ts',
    'consultants/consultant.controller.ts',
    'schedule/schedule.controller.ts'
  ])('%s refuses a customer right after authenticating', (path) => {
    const source = api(path);
    const authenticated = source.indexOf(
      'request.authentication = authentication;'
    );
    const refusal = source.indexOf(
      'assertStaffWhilePaused(request, authentication);'
    );
    const limiter = source.indexOf('this.rateLimiter.assertRequest(');
    expect(authenticated).toBeGreaterThan(-1);
    expect(refusal).toBeGreaterThan(authenticated);
    expect(limiter).toBeGreaterThan(refusal);
  });
});
