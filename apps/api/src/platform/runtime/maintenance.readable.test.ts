import 'reflect-metadata';

import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { Controller, Delete, Get, Patch, Post, Put, Req } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication
} from '@nestjs/platform-fastify';
import { SharedMaintenanceControl } from '@beauessence/domain/maintenance-control.node';

import { AppointmentController } from '../../appointments/appointment.controller.js';
import { CalendarPilotSessionController } from '../../auth/calendar-pilot-session.controller.js';
import { ConsultantController } from '../../consultants/consultant.controller.js';
import { ContactController } from '../../contacts/contact.controller.js';
import { ScheduleController } from '../../schedule/schedule.controller.js';
import { ApiExceptionFilter } from '../errors/api-exception.filter.js';
import {
  ControlledMaintenanceGate,
  MAINTENANCE_GATE
} from './maintenance-gate.js';
import {
  assertStaffWhilePaused,
  isReadableDuringMaintenance,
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
      expect(response.headers['x-clinic-maintenance']).toBeUndefined();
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
    expect(marked(CalendarPilotSessionController)).toEqual([
      'clientConfig',
      'me'
    ]);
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
