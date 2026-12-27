import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication
} from '@nestjs/platform-fastify';
import type {
  BusinessExportJob,
  BusinessExportListResponse
} from '@beauessence/contracts';
import {
  resolveApprovedBusinessDeliveryPolicy,
  ROLES
} from '@beauessence/domain';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { CalendarPilotSessionGuard } from '../auth/calendar-pilot.guard.js';
import { CALENDAR_PILOT_SESSIONS } from '../calendar/calendar-pilot.tokens.js';
import type { BusinessExportPosition } from '../firestore/business-delivery-export.repository.js';
import {
  DENIED_AUTHORIZATION_AUDIT,
  InMemoryDeniedAccessAuditSink
} from '../platform/authorization/denied-access-audit.port.js';
import { CANDIDATE_ROLE_PERMISSIONS } from '../platform/authorization/rbac.js';
import { ApiExceptionFilter } from '../platform/errors/api-exception.filter.js';
import { WP_B2_RATE_LIMITER } from '../platform/runtime/wp-b2-rate-limiter.js';
import { BUSINESS_EXPORT_APPLICATION } from './business-delivery.tokens.js';
import {
  BusinessExportApplicationService,
  type BusinessExportRepositoryPort
} from './business-export.application-service.js';
import { BusinessExportController } from './business-export.controller.js';
import { PASSED_CHECK } from '../../../../tests/helpers/passed-check.js';

// 合作終止「已簽收的匯出」：一次 10 筆，用游標往更早的列（OWNER-ANSWERS-2026-12-27）。
const URL = '/v1/business-delivery/exports';
const NOW = '2030-10-20T00:00:00.000Z';
const may = (allowed: boolean) =>
  ROLES.find(
    (role) =>
      CANDIDATE_ROLE_PERMISSIONS[role].includes('export_business_data') ===
      allowed
  )!;

/** 第 `n` 新的匯出（0 是最新的）。 */
const job = (n: number): BusinessExportJob => ({
  exportId: `exp_${String(n).padStart(40, '0')}`,
  status: 'ready',
  format: 'csv',
  from: '2030-10-01',
  to: '2030-10-31',
  rowCount: 0,
  byteLength: 3,
  sha256: 'b'.repeat(64),
  createdAt: new Date(Date.parse(NOW) - n * 60_000).toISOString(),
  downloadExpiresAt: '2030-10-21T00:00:00.000Z',
  downloadsRemaining: 3,
  purgeAt: '2030-10-27T00:00:00.000Z'
});

let stored: BusinessExportJob[] = [];
const reads: { limit: number; after: BusinessExportPosition | undefined }[] =
  [];
const repository = {
  list(_now: string, limit: number, after: BusinessExportPosition | undefined) {
    reads.push({ limit, after });
    const start =
      after === undefined
        ? 0
        : stored.findIndex((row) => row.exportId === after.exportId) + 1;
    const jobs = stored.slice(start, start + limit);
    const last = jobs.at(-1);
    return Promise.resolve({
      jobs,
      ...(last === undefined || start + limit >= stored.length
        ? {}
        : { next: { createdAt: last.createdAt, exportId: last.exportId } })
    });
  }
} as unknown as BusinessExportRepositoryPort;

@Module({
  controllers: [BusinessExportController],
  providers: [
    CalendarPilotSessionGuard,
    {
      provide: CALENDAR_PILOT_SESSIONS,
      useValue: {
        // The cookie value is the role.
        authenticate: (cookie: string) =>
          Promise.resolve({
            actorId: 'staff_uid_01',
            actorRole: cookie,
            sessionId: `s_${cookie}`
          }),
        assertCsrf: () => Promise.resolve()
      }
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
      provide: BUSINESS_EXPORT_APPLICATION,
      useValue: new BusinessExportApplicationService(
        {
          enabled: true,
          policy: resolveApprovedBusinessDeliveryPolicy(
            'BD-POLICY-2026-09-29',
            'internal_synthetic'
          ),
          scope: 'internal_synthetic',
          observedSince: '2030-09-01T00:00:00.000Z'
        },
        repository,
        {
          assertFresh: () => Promise.resolve(PASSED_CHECK),
          assertServerStepUp: () => Promise.resolve(PASSED_CHECK)
        },
        () => NOW
      )
    },
    {
      provide: DENIED_AUTHORIZATION_AUDIT,
      useValue: new InMemoryDeniedAccessAuditSink()
    },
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
beforeEach(() => {
  reads.length = 0;
});

const get = (query = '', role: string = may(true)) =>
  app.inject({
    method: 'GET',
    url: URL + query,
    headers: { cookie: `__session=${role}`, 'x-csrf-token': 'synthetic-csrf' }
  });

describe('GET /v1/business-delivery/exports', () => {
  it('walks 23 exports in pages of 10, newest first, then stops', async () => {
    stored = Array.from({ length: 23 }, (_, n) => job(n));
    const pages: string[][] = [];
    let query = '';
    for (;;) {
      const response = await get(query);
      expect(response.statusCode).toBe(200);
      const body = response.json<BusinessExportListResponse>();
      pages.push(body.exports.map((row) => row.exportId));
      if (body.nextCursor === undefined) break;
      query = `?cursor=${body.nextCursor}`;
    }
    expect(pages.map((page) => page.length)).toEqual([10, 10, 3]);
    expect(pages.flat()).toEqual(stored.map((row) => row.exportId));
    expect(reads).toEqual([
      { limit: 10, after: undefined },
      ...[9, 19].map((n) => ({
        limit: 10,
        after: { createdAt: job(n).createdAt, exportId: job(n).exportId }
      }))
    ]);
  });

  it('answers a call without a cursor as before when nothing follows', async () => {
    stored = [job(0)];
    const response = await get();
    expect(response.json()).toEqual({
      exports: [
        {
          exportId: job(0).exportId,
          label: '2030-10-01 至 2030-10-31｜建立 2030-10-20 08:00｜可下載'
        }
      ]
    });
  });

  it.each(['?cursor=nope', '?cursor=', '?limit=20'])(
    'refuses the query %s without reading',
    async (query) => {
      const response = await get(query);
      expect(response.statusCode).toBe(400);
      expect(reads).toEqual([]);
    }
  );

  it('checks the role before it looks at the cursor', async () => {
    const response = await get('?cursor=nope', may(false));
    expect(response.statusCode).toBe(403);
    expect(reads).toEqual([]);
  });
});
