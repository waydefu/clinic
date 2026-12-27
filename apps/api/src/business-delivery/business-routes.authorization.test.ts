import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication
} from '@nestjs/platform-fastify';
import {
  ROLES,
  resolveApprovedBusinessDeliveryPolicy
} from '@beauessence/domain';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { CalendarPilotSessionGuard } from '../auth/calendar-pilot.guard.js';
import { CALENDAR_PILOT_SESSIONS } from '../calendar/calendar-pilot.tokens.js';
import { CANDIDATE_ROLE_PERMISSIONS } from '../platform/authorization/rbac.js';
import { AuthenticationRequiredError } from '../platform/errors/api-error.js';
import { ApiExceptionFilter } from '../platform/errors/api-exception.filter.js';
import { WP_B2_RATE_LIMITER } from '../platform/runtime/wp-b2-rate-limiter.js';
import { BusinessDeliveryApplicationService } from './business-delivery.application-service.js';
import type { BusinessDeliveryConfig } from './business-delivery.config.js';
import { BusinessDeliveryController } from './business-delivery.controller.js';
import {
  BUSINESS_DELIVERY_APPLICATION,
  BUSINESS_EXPORT_APPLICATION,
  BUSINESS_RETENTION_APPLICATION,
  BUSINESS_TERMINATION_APPLICATION
} from './business-delivery.tokens.js';
import { BusinessExportApplicationService } from './business-export.application-service.js';
import { BusinessExportController } from './business-export.controller.js';
import { BusinessRetentionApplicationService } from './business-retention.application-service.js';
import { BusinessRetentionController } from './business-retention.controller.js';
import { BusinessTerminationApplicationService } from './business-termination.application-service.js';
import { BusinessTerminationController } from './business-termination.controller.js';
import { PASSED_CHECK } from '../../../../tests/helpers/passed-check.js';

// Wrap the real evaluator so each route's required permission can be observed.
const evaluateAccessSpy = vi.hoisted(() => vi.fn());
type RbacModule = typeof import('../platform/authorization/rbac.js');
vi.mock('../platform/authorization/rbac.js', async (importOriginal) => {
  const actual = await importOriginal<RbacModule>();
  evaluateAccessSpy.mockImplementation(actual.evaluateAccess);
  return { ...actual, evaluateAccess: evaluateAccessSpy };
});

const CONFIG: BusinessDeliveryConfig = {
  enabled: true,
  policy: resolveApprovedBusinessDeliveryPolicy(
    'BD-POLICY-2026-09-29',
    'internal_synthetic'
  ),
  scope: 'internal_synthetic',
  observedSince: '2030-09-01T00:00:00.000Z'
};
const NOW = '2030-10-20T00:00:00.000Z';
const EXPORT_ID = `exp_${'a'.repeat(40)}`;
const TERMINATION_ID = `term_${'a'.repeat(40)}`;

// Reads that feed a response return a legal empty shape; every other call
// resolves to "nothing found". Authorization must act before either matters.
const repositoryShapes: Record<string, unknown> = {
  milestoneState: { revision: 0, acknowledgements: {} },
  pendingDeletion: { patients: [] },
  identityReviews: { patients: [] },
  identityCandidates: { patientId: 'patient_synthetic_01', candidates: [] },
  // Terminations read a plain list, exports a page of one.
  list: Object.assign([], { jobs: [] })
};
const emptyRepository = new Proxy(
  {},
  {
    get: (_target, name: string) => () =>
      Promise.resolve(repositoryShapes[name])
  }
) as never;
const reauthentication = {
  assertFresh: () => Promise.resolve(PASSED_CHECK),
  assertServerStepUp: () => Promise.resolve(PASSED_CHECK)
};
const make = <T>(Service: new (...args: never[]) => T): T =>
  new (Service as new (...args: unknown[]) => T)(
    CONFIG,
    emptyRepository,
    reauthentication,
    () => NOW
  );

// Cookie value is "<role>"; "bad" is an unverifiable session.
const sessions = {
  authenticate: (cookie: string) =>
    cookie === 'bad'
      ? Promise.reject(new AuthenticationRequiredError())
      : Promise.resolve({
          actorId: 'staff_uid_01',
          actorRole: cookie,
          sessionId: `s_${cookie}`
        }),
  assertCsrf: (_id: string, csrf: string) =>
    csrf === 'csrf-ok'
      ? Promise.resolve()
      : Promise.reject(new AuthenticationRequiredError())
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
    { provide: CALENDAR_PILOT_SESSIONS, useValue: sessions },
    {
      provide: WP_B2_RATE_LIMITER,
      useValue: {
        authenticateAttempt: (_i: unknown, verify: () => Promise<unknown>) =>
          verify(),
        assertRequest: () => Promise.resolve()
      }
    },
    {
      provide: BUSINESS_DELIVERY_APPLICATION,
      useFactory: () => make(BusinessDeliveryApplicationService)
    },
    {
      provide: BUSINESS_EXPORT_APPLICATION,
      useFactory: () => make(BusinessExportApplicationService)
    },
    {
      provide: BUSINESS_RETENTION_APPLICATION,
      useFactory: () => make(BusinessRetentionApplicationService)
    },
    {
      provide: BUSINESS_TERMINATION_APPLICATION,
      useFactory: () => make(BusinessTerminationApplicationService)
    },
    { provide: APP_FILTER, useClass: ApiExceptionFilter }
  ]
})
class Harness {}

interface Route {
  readonly method: 'GET' | 'POST';
  readonly url: string;
  readonly permission: string;
  /** Status an allowed role gets with the fake repository (200, or 400/404 from validation or lookup). */
  readonly status: number;
  readonly body?: object;
  /** The URL carries a resource id that must not resolve to anyone's record. */
  readonly unknownResource?: boolean;
}

const BD = '/v1/business-delivery';
const R = `${BD}/retention`;
const ROUTES: readonly Route[] = [
  {
    method: 'GET',
    url: `${BD}/monthly-usage`,
    permission: 'read_business_delivery',
    status: 400
  },
  {
    method: 'GET',
    url: `${BD}/milestones`,
    permission: 'read_business_delivery',
    status: 200
  },
  {
    method: 'POST',
    url: `${BD}/milestones/ms_unknown_01/acknowledgements`,
    permission: 'acknowledge_business_milestone',
    status: 404,
    body: {},
    unknownResource: true
  },
  {
    method: 'POST',
    url: `${BD}/milestones/formal_launch/corrections`,
    permission: 'acknowledge_business_milestone',
    status: 400,
    body: {}
  },
  {
    method: 'POST',
    url: `${R}/archive`,
    permission: 'manage_business_retention',
    status: 400,
    body: {}
  },
  {
    method: 'POST',
    url: `${R}/restore`,
    permission: 'manage_business_retention',
    status: 400,
    body: {}
  },
  {
    method: 'POST',
    url: `${R}/patient-search`,
    permission: 'manage_business_retention',
    status: 400,
    body: {}
  },
  {
    method: 'GET',
    url: `${R}/identity-reviews`,
    permission: 'manage_business_retention',
    status: 200
  },
  {
    method: 'GET',
    url: `${R}/identity-candidates?patientId=patient_synthetic_01`,
    permission: 'manage_business_retention',
    status: 200
  },
  {
    method: 'POST',
    url: `${R}/confirm-identity`,
    permission: 'manage_business_retention',
    status: 400,
    body: {}
  },
  {
    method: 'POST',
    url: `${R}/permanent-delete`,
    permission: 'delete_or_hold_patient_records',
    status: 400,
    body: {}
  },
  {
    method: 'POST',
    url: `${R}/legal-hold`,
    permission: 'delete_or_hold_patient_records',
    status: 400,
    body: {}
  },
  {
    method: 'GET',
    url: `${R}/pending-deletion`,
    permission: 'manage_business_retention',
    status: 200
  },
  {
    method: 'POST',
    url: `${BD}/exports`,
    permission: 'export_business_data',
    status: 400,
    body: {}
  },
  {
    method: 'GET',
    url: `${BD}/exports`,
    permission: 'export_business_data',
    status: 200
  },
  {
    method: 'GET',
    url: `${BD}/exports/${EXPORT_ID}`,
    permission: 'export_business_data',
    status: 404,
    unknownResource: true
  },
  {
    method: 'GET',
    url: `${BD}/exports/${EXPORT_ID}/download`,
    permission: 'export_business_data',
    status: 404,
    unknownResource: true
  },
  {
    method: 'POST',
    url: `${BD}/exports/${EXPORT_ID}/revoke`,
    permission: 'export_business_data',
    status: 404,
    body: { idempotencyKey: 'revoke-key-000001' },
    unknownResource: true
  },
  {
    method: 'POST',
    url: `${BD}/terminations`,
    permission: 'manage_business_termination',
    status: 400,
    body: {}
  },
  {
    method: 'GET',
    url: `${BD}/terminations`,
    permission: 'manage_business_termination',
    status: 200
  },
  {
    method: 'GET',
    url: `${BD}/terminations/${TERMINATION_ID}`,
    permission: 'manage_business_termination',
    status: 404,
    unknownResource: true
  },
  {
    method: 'POST',
    url: `${BD}/terminations/${TERMINATION_ID}/acknowledgements`,
    permission: 'manage_business_termination',
    status: 400,
    body: {}
  },
  {
    method: 'POST',
    url: `${BD}/terminations/${TERMINATION_ID}/close`,
    permission: 'manage_business_termination',
    status: 400,
    body: {}
  },
  {
    method: 'POST',
    url: `${BD}/terminations/${TERMINATION_ID}/cancel`,
    permission: 'manage_business_termination',
    status: 400,
    body: {}
  }
];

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

function call(route: Route, cookie?: string, csrf: string | null = 'csrf-ok') {
  return app.inject({
    method: route.method,
    url: route.url,
    headers: {
      ...(cookie === undefined ? {} : { cookie: `__session=${cookie}` }),
      ...(csrf === null ? {} : { 'x-csrf-token': csrf }),
      'x-reauth-id-token': 'fresh'
    },
    ...(route.body === undefined ? {} : { payload: route.body })
  });
}

const holders = (permission: string) =>
  ROLES.filter((role) =>
    (CANDIDATE_ROLE_PERMISSIONS[role] as readonly string[]).includes(permission)
  );

describe('business-delivery routes: authentication', () => {
  it.each(ROUTES)('$method $url rejects no session (401)', async (route) => {
    expect((await call(route)).statusCode).toBe(401);
  });

  it.each(ROUTES)(
    '$method $url rejects an unverifiable session (401)',
    async (route) => {
      expect((await call(route, 'bad')).statusCode).toBe(401);
    }
  );

  it.each(ROUTES.filter((r) => r.method === 'POST'))(
    '$method $url rejects a missing CSRF token (401)',
    async (route) => {
      const holder = holders(route.permission)[0] ?? 'unknown';
      expect((await call(route, holder, null)).statusCode).toBe(401);
    }
  );
});

describe('business-delivery routes: role authorization', () => {
  // BD-POLICY-2026-09-29 as amended by MAINTAINER-ROLE-2026-12-15: the
  // manager and the system_admin maintainer hold every business permission
  // except confirming launch and final payment and, by OWNER-CONFIRM-2026-12-23,
  // permanent deletion and legal hold. Those stay manager-only.
  // Pinned literally: reading the table back would pass if it were widened.
  const MANAGER_ONLY = [
    'acknowledge_business_milestone',
    'delete_or_hold_patient_records'
  ];
  it.each([...new Set(ROUTES.map((r) => r.permission))])(
    'grants %s only to the roles the owner named',
    (permission) => {
      expect(holders(permission)).toEqual(
        MANAGER_ONLY.includes(permission)
          ? ['manager']
          : ['manager', 'system_admin']
      );
    }
  );

  it.each(ROUTES)(
    '$method $url checks the $permission permission',
    async (route) => {
      evaluateAccessSpy.mockClear();
      await call(route, 'manager');
      const checked = evaluateAccessSpy.mock.calls.map(
        (args) => (args[1] as { permission: string }).permission
      );
      expect(checked).toContain(route.permission);
      expect(checked.every((p) => p === route.permission)).toBe(true);
    }
  );

  it.each(
    ROUTES.flatMap((route) =>
      [
        ...ROLES.filter((r) => !holders(route.permission).includes(r)),
        'unknown'
      ].map((role) => ({ ...route, role }))
    )
  )('$method $url forbids role $role (403)', async ({ role, ...route }) => {
    expect((await call(route, role)).statusCode).toBe(403);
  });

  it.each(
    ROUTES.flatMap((route) =>
      holders(route.permission).map((role) => ({ ...route, role }))
    )
  )(
    '$method $url answers an allowed role $role with its expected status',
    async ({ role, ...route }) => {
      expect((await call(route, role)).statusCode).toBe(route.status);
    }
  );

  it.each(ROUTES.filter((r) => r.unknownResource))(
    '$method $url answers 404 for a resource that is not found',
    async (route) => {
      const holder = holders(route.permission)[0]!;
      expect((await call(route, holder)).statusCode).toBe(404);
    }
  );
});
