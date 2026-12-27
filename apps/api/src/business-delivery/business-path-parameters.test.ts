import 'reflect-metadata';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication
} from '@nestjs/platform-fastify';
import { resolveApprovedBusinessDeliveryPolicy } from '@beauessence/domain';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { CalendarPilotSessionGuard } from '../auth/calendar-pilot.guard.js';
import { CALENDAR_PILOT_SESSIONS } from '../calendar/calendar-pilot.tokens.js';
import {
  DENIED_AUTHORIZATION_AUDIT,
  InMemoryDeniedAccessAuditSink
} from '../platform/authorization/denied-access-audit.port.js';
import { ApiExceptionFilter } from '../platform/errors/api-exception.filter.js';
import { WP_B2_RATE_LIMITER } from '../platform/runtime/wp-b2-rate-limiter.js';
import { BusinessDeliveryApplicationService } from './business-delivery.application-service.js';
import type { BusinessDeliveryConfig } from './business-delivery.config.js';
import { BusinessDeliveryController } from './business-delivery.controller.js';
import {
  BUSINESS_DELIVERY_APPLICATION,
  BUSINESS_EXPORT_APPLICATION,
  BUSINESS_TERMINATION_APPLICATION
} from './business-delivery.tokens.js';
import { BusinessExportApplicationService } from './business-export.application-service.js';
import { BusinessExportController } from './business-export.controller.js';
import { BusinessTerminationApplicationService } from './business-termination.application-service.js';
import { BusinessTerminationController } from './business-termination.controller.js';
import { PASSED_CHECK } from '../../../../tests/helpers/passed-check.js';

// What a caller sees for a malformed resource id on the seven routes that take
// one: feature off (404), wrong role (403, audited), malformed id (404, same
// body as an id nobody has), and only then the request body (400).

const HEX = 'a'.repeat(40);
const ENABLED: BusinessDeliveryConfig = {
  enabled: true,
  policy: resolveApprovedBusinessDeliveryPolicy(
    'BD-POLICY-2026-09-29',
    'internal_synthetic'
  ),
  scope: 'internal_synthetic',
  observedSince: '2030-09-01T00:00:00.000Z'
};

const repositoryCalls: { name: string; args: unknown[] }[] = [];
const repository = new Proxy(
  {},
  {
    get:
      (_target, name: string) =>
      (...args: unknown[]) => {
        repositoryCalls.push({ name, args });
        return Promise.resolve(undefined);
      }
  }
);
const denials = new InMemoryDeniedAccessAuditSink();

async function start(
  config: BusinessDeliveryConfig
): Promise<NestFastifyApplication> {
  const application = (
    provide: symbol | string,
    Service: new (...args: never[]) => unknown
  ) => ({
    provide,
    useFactory: () =>
      new (Service as new (...args: unknown[]) => unknown)(
        config,
        repository,
        {
          assertFresh: () => Promise.resolve(PASSED_CHECK),
          assertServerStepUp: () => Promise.resolve(PASSED_CHECK)
        },
        () => '2030-10-20T00:00:00.000Z'
      )
  });
  const app = await NestFactory.create<NestFastifyApplication>(
    {
      module: class Harness {},
      controllers: [
        BusinessDeliveryController,
        BusinessExportController,
        BusinessTerminationController
      ],
      providers: [
        CalendarPilotSessionGuard,
        {
          provide: CALENDAR_PILOT_SESSIONS,
          useValue: {
            // Cookie value is the role.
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
        application(
          BUSINESS_DELIVERY_APPLICATION,
          BusinessDeliveryApplicationService
        ),
        application(
          BUSINESS_EXPORT_APPLICATION,
          BusinessExportApplicationService
        ),
        application(
          BUSINESS_TERMINATION_APPLICATION,
          BusinessTerminationApplicationService
        ),
        { provide: DENIED_AUTHORIZATION_AUDIT, useValue: denials },
        { provide: APP_FILTER, useClass: ApiExceptionFilter }
      ]
    },
    new FastifyAdapter({ logger: false }),
    { logger: false, abortOnError: false }
  );
  app.setGlobalPrefix('v1');
  await app.init();
  return app;
}

let enabled: NestFastifyApplication;
let disabled: NestFastifyApplication;
beforeAll(async () => {
  enabled = await start(ENABLED);
  disabled = await start({ enabled: false });
});
afterAll(async () => {
  await enabled?.close();
  await disabled?.close();
});
beforeEach(() => {
  repositoryCalls.length = 0;
});

const MALFORMED_EXPORT_IDS = [
  'unknown',
  'exp_',
  'exp_short',
  '..%2Fexp',
  `exp_${HEX.slice(1)}`,
  `exp_${HEX}a`,
  `exp_${HEX.toUpperCase()}`,
  `term_${HEX}`,
  `%20exp_${HEX}`,
  `exp_${HEX}%0A`,
  `exp_${HEX}%2Fx`
];
const MALFORMED_TERMINATION_IDS = MALFORMED_EXPORT_IDS.map((id) =>
  id.startsWith('term_') ? `exp_${HEX}` : id.replace('exp_', 'term_')
);
const MALFORMED_MILESTONE_IDS = [
  'unknown',
  'trial_adjustment',
  'FORMAL_LAUNCH',
  'formal_launch%0A',
  '%20final_payment',
  '__proto__'
];

const ROUTES = [
  {
    method: 'POST',
    url: '/v1/business-delivery/milestones/:id/acknowledgements',
    valid: 'formal_launch',
    malformed: MALFORMED_MILESTONE_IDS
  },
  {
    method: 'GET',
    url: '/v1/business-delivery/exports/:id',
    valid: `exp_${HEX}`,
    malformed: MALFORMED_EXPORT_IDS
  },
  {
    method: 'GET',
    url: '/v1/business-delivery/exports/:id/download',
    valid: `exp_${HEX}`,
    malformed: MALFORMED_EXPORT_IDS
  },
  {
    method: 'POST',
    url: '/v1/business-delivery/exports/:id/revoke',
    valid: `exp_${HEX}`,
    malformed: MALFORMED_EXPORT_IDS
  },
  {
    method: 'GET',
    url: '/v1/business-delivery/terminations/:id',
    valid: `term_${HEX}`,
    malformed: MALFORMED_TERMINATION_IDS
  },
  {
    method: 'POST',
    url: '/v1/business-delivery/terminations/:id/acknowledgements',
    valid: `term_${HEX}`,
    malformed: MALFORMED_TERMINATION_IDS
  },
  {
    method: 'POST',
    url: '/v1/business-delivery/terminations/:id/close',
    valid: `term_${HEX}`,
    malformed: MALFORMED_TERMINATION_IDS
  },
  {
    method: 'POST',
    url: '/v1/business-delivery/terminations/:id/cancel',
    valid: `term_${HEX}`,
    malformed: MALFORMED_TERMINATION_IDS
  }
] as const;

/** Every POST sends a body its schema rejects, so a 400 means it got that far. */
async function call(
  app: NestFastifyApplication,
  route: (typeof ROUTES)[number],
  id: string,
  role: string
) {
  const response = await app.inject({
    method: route.method,
    url: route.url.replace(':id', id),
    headers: { cookie: `__session=${role}`, 'x-csrf-token': 'csrf-ok' },
    ...(route.method === 'POST' ? { payload: { unexpected: true } } : {})
  });
  const body: unknown = JSON.parse(
    response.body.replace(/"correlationId":"[^"]*"/, '"correlationId":"x"')
  );
  return { status: response.statusCode, body };
}

describe.each(ROUTES)('$method $url', (route) => {
  it('answers 404 to anyone while the feature is off', async () => {
    for (const role of ['manager', 'front_desk'])
      for (const id of [route.valid, route.malformed[0]])
        expect((await call(disabled, route, id, role)).status).toBe(404);
  });

  it('checks and audits the role before it looks at the id', async () => {
    for (const id of [route.valid, ...route.malformed]) {
      const before = denials.list().length;
      expect((await call(enabled, route, id, 'front_desk')).status, id).toBe(
        403
      );
      expect(denials.list().length, id).toBe(before + 1);
    }
  });

  it('answers a malformed id like an unknown one, before the body', async () => {
    const off = await call(disabled, route, route.valid, 'manager');
    for (const id of route.malformed)
      expect(await call(enabled, route, id, 'manager'), id).toEqual(off);
    expect(repositoryCalls).toEqual([]);
  });

  it('lets a well-formed id through to the next check', async () => {
    const { status } = await call(enabled, route, route.valid, 'manager');
    expect(status).toBe(route.method === 'POST' ? 400 : 404);
    if (route.method === 'GET')
      expect(repositoryCalls[0]?.args[0]).toBe(route.valid);
  });
});
