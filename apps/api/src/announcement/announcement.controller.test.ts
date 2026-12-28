import 'reflect-metadata';

import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication
} from '@nestjs/platform-fastify';
import type { StructuredLog } from '@beauessence/domain';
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
import { createAnnouncementAuthorizationPolicy } from '../platform/authorization/rbac-appointment-policy.js';
import { ApiExceptionFilter } from '../platform/errors/api-exception.filter.js';
import { DomainError } from '@beauessence/domain';
import { SharedMaintenanceControl } from '@beauessence/domain/maintenance-control.node';
import {
  ControlledMaintenanceGate,
  MAINTENANCE_GATE
} from '../platform/runtime/maintenance-gate.js';
import { MaintenanceGuard } from '../platform/runtime/maintenance.guard.js';
import { WP_B2_RATE_LIMITER } from '../platform/runtime/wp-b2-rate-limiter.js';
import { AnnouncementApplicationService } from './announcement.application-service.js';
import {
  ANNOUNCEMENT_APPLICATION,
  AnnouncementController
} from './announcement.controller.js';
import type {
  AnnouncementRepositoryPort,
  StoredAnnouncement
} from './announcement.repository-port.js';

const KEY = 'announcement_request_0001';
const PUBLISHED: StoredAnnouncement = {
  status: 'published',
  title: '休診通知',
  body: '下週一休診。\n週二照常。',
  revision: 3,
  updatedAt: '2026-12-20T02:00:00.000Z'
};
const DRAFT: StoredAnnouncement = {
  ...PUBLISHED,
  status: 'draft',
  title: '尚未發布的草稿',
  body: '草稿內文。'
};

const repository = {
  read: vi.fn<AnnouncementRepositoryPort['read']>(() =>
    Promise.resolve(PUBLISHED)
  ),
  save: vi.fn<AnnouncementRepositoryPort['save']>((command) =>
    Promise.resolve({
      status: command.status,
      title: command.title,
      body: command.body,
      revision: command.expectedRevision + 1,
      updatedAt: command.requestedAt
    })
  )
};
const logs: StructuredLog[] = [];
let paused = false;
const assertRequest = vi.fn(() => Promise.resolve());

const authenticator: AppointmentAuthenticator = {
  authenticate: (request) =>
    Promise.resolve({
      actorId: 'actor_001',
      actorRole:
        (request.headers['x-test-role'] as string | undefined) ?? 'patient'
    })
};

@Module({
  controllers: [AnnouncementController],
  providers: [
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
    { provide: APP_GUARD, useClass: MaintenanceGuard },
    {
      provide: MAINTENANCE_GATE,
      useFactory: () =>
        new ControlledMaintenanceGate(
          new SharedMaintenanceControl(
            () =>
              Promise.resolve({
                underMaintenance: paused,
                expiresAtUtc: '2029-12-01T00:00:00.000Z'
              }),
            () => '2026-12-20T02:00:00.000Z'
          )
        )
    },
    { provide: APPOINTMENT_AUTHENTICATOR, useValue: authenticator },
    {
      provide: ANNOUNCEMENT_APPLICATION,
      useValue: new AnnouncementApplicationService(
        repository,
        createAnnouncementAuthorizationPolicy(
          (context) => context.actorRole as CandidateRole
        ),
        { nowUtc: () => '2026-12-20T03:00:00.000Z' },
        { next: () => 'corr_001' },
        { emit: (log: StructuredLog) => void logs.push(log) }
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
        assertRequest
      }
    }
  ]
})
class AnnouncementHarnessModule {}

describe('AnnouncementController', () => {
  let app: NestFastifyApplication;

  beforeEach(async () => {
    vi.clearAllMocks();
    logs.length = 0;
    repository.read.mockImplementation(() => Promise.resolve(PUBLISHED));
    app = await NestFactory.create<NestFastifyApplication>(
      AnnouncementHarnessModule,
      new FastifyAdapter({ logger: false }),
      { logger: false }
    );
    app.setGlobalPrefix('v1');
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterEach(() => app.close());

  const call = (
    method: 'GET' | 'PUT',
    path = '',
    role?: string,
    payload?: object
  ) =>
    app.inject({
      method,
      url: `/v1/announcement${path}`,
      headers: role === undefined ? {} : { 'x-test-role': role },
      ...(payload === undefined ? {} : { payload })
    });
  const body = (over: object = {}) => ({
    idempotencyKey: KEY,
    expectedRevision: 3,
    status: 'published',
    title: '休診通知',
    body: '下週一休診。',
    ...over
  });

  // OWNER-ANSWERS-2026-12-17：暫停時已登入的員工可以看，不能改。
  describe('while the booking page is paused', () => {
    beforeEach(() => {
      paused = true;
    });
    afterEach(() => {
      paused = false;
    });

    it('lets a manager and a maintainer read the draft', async () => {
      repository.read.mockImplementation(() => Promise.resolve(DRAFT));
      for (const role of ['manager', 'system_admin']) {
        const response = await call('GET', '/draft', role);
        expect(response.statusCode).toBe(200);
        expect(response.headers['x-clinic-maintenance']).toBe('on');
        expect(response.body).toContain(DRAFT.title);
      }
    });

    it('saves nothing, and shows nothing to anybody else', async () => {
      repository.read.mockImplementation(() => Promise.resolve(DRAFT));
      const answers = [
        await call('PUT', '', 'manager', body()),
        await call('GET', '/draft'),
        await call('GET', '/draft', 'patient'),
        await call('GET')
      ];
      expect(answers.map(({ statusCode }) => statusCode)).toEqual([
        503, 503, 503, 503
      ]);
      expect((await call('GET', '/draft', 'front_desk')).statusCode).toBe(403);
      expect(repository.read).not.toHaveBeenCalled();
      expect(repository.save).not.toHaveBeenCalled();
    });
  });

  describe('GET /v1/announcement (anyone)', () => {
    it('answers an anonymous caller with the published words and a time only', async () => {
      const response = await call('GET');
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        announcement: {
          title: PUBLISHED.title,
          body: PUBLISHED.body,
          updatedAt: PUBLISHED.updatedAt
        }
      });
      expect(assertRequest).toHaveBeenCalledWith(
        expect.objectContaining({ write: false })
      );
    });

    it('never shows a draft', async () => {
      repository.read.mockImplementation(() => Promise.resolve(DRAFT));
      const response = await call('GET');
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ announcement: null });
      expect(response.body).not.toContain(DRAFT.title);
    });

    it('answers null when nothing was ever saved', async () => {
      repository.read.mockImplementation(() => Promise.resolve(undefined));
      expect((await call('GET')).json()).toEqual({ announcement: null });
    });

    it('answers null and logs without the words when the read fails', async () => {
      repository.read.mockImplementation(() =>
        Promise.reject(new Error(`unavailable ${PUBLISHED.title}`))
      );
      const response = await call('GET');
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ announcement: null });
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({ errorCode: 'ANNOUNCEMENT_READ_FAILED' });
      expect(JSON.stringify(logs)).not.toContain(PUBLISHED.title);
    });

    it('answers null for a stored record the contract would refuse', async () => {
      repository.read.mockImplementation(() =>
        Promise.resolve({ ...PUBLISHED, title: '' })
      );
      const response = await call('GET');
      // The public shape is checked on the way out; a bad record must not 500.
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ announcement: null });
    });
  });

  describe('GET /v1/announcement/draft', () => {
    it('is for managers and maintainers only, and denies before reading', async () => {
      for (const role of ['manager', 'system_admin']) {
        const response = await call('GET', '/draft', role);
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({
          revision: 3,
          title: '休診通知'
        });
      }
      repository.read.mockClear();
      for (const role of [
        'front_desk',
        'consultant',
        'physician',
        'auditor',
        'patient'
      ])
        expect((await call('GET', '/draft', role)).statusCode).toBe(403);
      expect((await call('GET', '/draft')).statusCode).toBe(403);
      expect(repository.read).not.toHaveBeenCalled();
    });

    it('shows a draft and an empty one that was never saved', async () => {
      repository.read.mockImplementation(() => Promise.resolve(DRAFT));
      expect((await call('GET', '/draft', 'manager')).json()).toMatchObject({
        status: 'draft',
        title: DRAFT.title
      });
      repository.read.mockImplementation(() => Promise.resolve(undefined));
      expect((await call('GET', '/draft', 'manager')).json()).toEqual({
        status: 'draft',
        title: '',
        body: '',
        revision: 0,
        updatedAt: null
      });
    });
  });

  describe('PUT /v1/announcement', () => {
    it('saves for a manager with the server clock and an audit context', async () => {
      const response = await call('PUT', '', 'manager', body());
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        status: 'published',
        title: '休診通知',
        body: '下週一休診。',
        revision: 4,
        updatedAt: '2026-12-20T03:00:00.000Z'
      });
      const command = repository.save.mock.calls[0]?.[0];
      expect(command).toMatchObject({
        expectedRevision: 3,
        requestedAt: '2026-12-20T03:00:00.000Z',
        audit: { actorId: 'actor_001', actorRole: 'manager' }
      });
      expect(assertRequest).toHaveBeenCalledWith(
        expect.objectContaining({ write: true })
      );
    });

    it('lets a maintainer save and gives every other role 403 before storage', async () => {
      expect((await call('PUT', '', 'system_admin', body())).statusCode).toBe(
        200
      );
      repository.save.mockClear();
      for (const role of [
        'front_desk',
        'consultant',
        'physician',
        'auditor',
        'patient'
      ])
        expect((await call('PUT', '', role, body())).statusCode).toBe(403);
      expect((await call('PUT', '', undefined, body())).statusCode).toBe(403);
      expect(repository.save).not.toHaveBeenCalled();
    });

    it('answers 409 CONFLICT when the revision is stale', async () => {
      repository.save.mockRejectedValueOnce(
        new DomainError('SCHEDULE_VERSION_CONFLICT', 'stale')
      );
      const response = await call('PUT', '', 'manager', body());
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ error: { code: 'CONFLICT' } });
    });

    it('answers 409 IDEMPOTENCY_MISMATCH when the key meets other content', async () => {
      repository.save.mockRejectedValueOnce(
        new DomainError('IDEMPOTENCY_KEY_REUSED', 'reused')
      );
      const response = await call('PUT', '', 'manager', body());
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({
        error: { code: 'IDEMPOTENCY_MISMATCH' }
      });
    });

    it.each([
      ['an empty title', { title: '' }],
      ['a title over 40 characters', { title: '診'.repeat(41) }],
      ['a body over 200 characters', { body: '診'.repeat(201) }],
      ['a control character', { body: '休診\u0007' }],
      ['an unknown status', { status: 'archived' }],
      ['an unknown field', { updatedByActorId: 'actor_002' }],
      ['no revision', { expectedRevision: undefined }]
    ])('answers 400 for %s without storage', async (_label, over) => {
      const response = await call('PUT', '', 'manager', body(over));
      expect(response.statusCode).toBe(400);
      expect(repository.save).not.toHaveBeenCalled();
    });

    it('keeps markup as plain characters', async () => {
      await call('PUT', '', 'manager', body({ body: '<b>休診</b>' }));
      expect(repository.save.mock.calls[0]?.[0].body).toBe('<b>休診</b>');
    });
  });
});
