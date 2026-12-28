import 'reflect-metadata';
import { readFileSync } from 'node:fs';
import { Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication
} from '@nestjs/platform-fastify';
import { DomainError, OPERATIONAL_ROLES } from '@beauessence/domain';
import { SharedMaintenanceControl } from '@beauessence/domain/maintenance-control.node';
import { afterEach, describe, expect, it } from 'vitest';

// prettier-ignore
// @ts-expect-error — the gate's helpers are plain ESM without declarations.
import { matchesLoggingFilter } from '../../../../../scripts/logging-filter.mjs';
// prettier-ignore
// @ts-expect-error — the gate's helpers are plain ESM without declarations.
import { parseTerraformLoggingMetricFilters } from '../../../../../scripts/wp-b4-alert-definitions.mjs';
import {
  APPOINTMENT_APPLICATION,
  APPOINTMENT_AUTHENTICATOR,
  AppointmentController
} from '../../appointments/appointment.controller.js';
import {
  INTERNAL_TEST_BOOKING_CLOCK,
  INTERNAL_TEST_BOOKING_SETTINGS
} from '../../internal-test-booking/internal-test-booking.tokens.js';
import type { DurableRateLimitStore } from '../runtime/durable-rate-limit-store.js';
import { ControlledMaintenanceGate } from '../runtime/maintenance-gate.js';
import {
  STRUCTURED_LOGGER,
  StdoutStructuredLogger
} from '../runtime/structured-logger.js';
import {
  WP_B2_RATE_LIMITER,
  WpB2RateLimiter
} from '../runtime/wp-b2-rate-limiter.js';
import { ServiceUnavailableError } from './api-error.js';
import { ApiExceptionFilter } from './api-exception.filter.js';

/**
 * The line the API really writes when a booking request really fails, held
 * against the filters Terraform really declares.
 */
const FILTERS = parseTerraformLoggingMetricFilters(
  readFileSync(
    new URL(
      '../../../../../infra/terraform/wp-b4-alerting/main.tf',
      import.meta.url
    ),
    'utf8'
  )
) as Map<string, string>;

const PRIVATE = 'synthetic_private_detail';
const WRITES = [
  [
    'create',
    '/v1/bookings',
    {
      idempotencyKey: 'booking_request_synthetic',
      slotId: 'slot_synthetic',
      serviceId: 'service_synthetic',
      bookingKind: 'initial'
    }
  ],
  [
    'reschedule',
    '/v1/bookings/appointment_synthetic/reschedule',
    {
      idempotencyKey: 'reschedule_request_synthetic',
      targetSlotId: 'slot_synthetic'
    }
  ],
  [
    'cancel',
    '/v1/bookings/appointment_synthetic/cancel',
    { idempotencyKey: 'cancel_request_synthetic' }
  ]
] as const;

let app: NestFastifyApplication | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

/** One failing request; returns the status and the metrics its lines feed. */
async function request(
  error: Error,
  method: 'GET' | 'POST',
  url: string,
  payload?: object
) {
  const written: string[] = [];
  const fail = () => Promise.reject(error);
  @Module({
    controllers: [AppointmentController],
    providers: [
      {
        provide: APPOINTMENT_APPLICATION,
        useValue: {
          create: fail,
          reschedule: fail,
          cancel: fail,
          arrive: fail,
          get: fail
        }
      },
      {
        provide: APPOINTMENT_AUTHENTICATOR,
        useValue: {
          authenticate: () =>
            Promise.resolve({
              actorId: 'staff_synthetic',
              actorRole: OPERATIONAL_ROLES[0]
            })
        }
      },
      {
        provide: INTERNAL_TEST_BOOKING_CLOCK,
        useValue: { nowUtc: () => '2026-12-27T00:00:00.000Z' }
      },
      {
        provide: INTERNAL_TEST_BOOKING_SETTINGS,
        useValue: {
          enabled: true,
          expiresAtUtc: '2026-12-28T00:00:00.000Z',
          projectId: 'beauessence-clinic-stg-c1a01',
          emulatorHost: undefined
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
        provide: STRUCTURED_LOGGER,
        useValue: new StdoutStructuredLogger(Date.now, (line) => {
          written.push(line);
        })
      },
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
  const response = await app.inject({
    method,
    url,
    ...(payload === undefined ? {} : { payload })
  });
  expect(written.join()).not.toContain(PRIVATE);
  expect(written.join()).not.toContain('_synthetic');
  const lines = written.map((line) => JSON.parse(line) as object);
  return {
    status: response.statusCode,
    lines,
    counted: [...FILTERS]
      .flatMap(([metric, filter]) =>
        lines
          .filter(
            (jsonPayload) =>
              matchesLoggingFilter(filter, { jsonPayload }) as boolean
          )
          .map(() => metric)
      )
      .sort()
  };
}

const firestoreError = (code: number) =>
  Object.assign(new Error(`${code} ${PRIVATE}`), { code, details: PRIVATE });

describe('API lines and the WP-B4 alert conditions', () => {
  it.each(WRITES)(
    'counts a system failure of %s as a booking write failure',
    async (_name, url, payload) => {
      await expect(
        request(new Error(PRIVATE), 'POST', url, payload)
      ).resolves.toMatchObject({
        status: 500,
        counted: ['wp-b4-booking-write-failure', 'wp-b4-http-5xx']
      });
    }
  );

  it.each(WRITES)(
    'counts nothing when %s meets a taken slot, a closed gate or bad input',
    async (_name, url, payload) => {
      for (const [error, status] of [
        [new DomainError('SLOT_UNAVAILABLE', PRIVATE), 409],
        [new ServiceUnavailableError(), 503],
        [new DomainError('INVALID_VALUE', PRIVATE), 400]
      ] as const) {
        await expect(
          request(error, 'POST', url, payload)
        ).resolves.toMatchObject({ status, counted: [] });
        await app?.close();
      }
    }
  );

  it.each(WRITES)(
    'also counts a transaction failure when Firestore ends %s',
    async (_name, url, payload) => {
      const result = await request(firestoreError(10), 'POST', url, payload);
      expect(result).toMatchObject({
        status: 500,
        // The 5xx alert counts the request once, not once per line.
        counted: [
          'wp-b4-booking-transaction-failure',
          'wp-b4-booking-write-failure',
          'wp-b4-http-5xx'
        ]
      });
      expect(result.lines[1]).toMatchObject({
        operation: 'booking_transaction',
        result: 'error',
        errorCode: 'FIRESTORE_ABORTED'
      });
    }
  );

  it('counts a transaction failure of the other booking writes, not of a read', async () => {
    await expect(
      request(
        firestoreError(14),
        'POST',
        '/v1/bookings/appointment_synthetic/arrive',
        { idempotencyKey: 'arrive_request_synthetic' }
      )
    ).resolves.toMatchObject({
      counted: ['wp-b4-booking-transaction-failure', 'wp-b4-http-5xx']
    });
    await app?.close();
    await expect(
      request(firestoreError(14), 'GET', '/v1/bookings/appointment_synthetic')
    ).resolves.toMatchObject({ status: 500, counted: ['wp-b4-http-5xx'] });
  });

  it.each([
    ['a status outside the gRPC range', 403],
    ['no failure at all', 0]
  ])('takes %s for an ordinary error', async (_name, code) => {
    const [, url, payload] = WRITES[0];
    await expect(
      request(firestoreError(code), 'POST', url, payload)
    ).resolves.toMatchObject({
      counted: ['wp-b4-booking-write-failure', 'wp-b4-http-5xx']
    });
  });

  /** What the code in front of every route throws, from the real thing. */
  const thrownBy = (work: () => Promise<unknown>): Promise<Error> =>
    work().then(
      () => Promise.reject(new Error('Expected a refusal.')),
      (error: unknown) => error as Error
    );
  const gate = (read: () => Promise<unknown>) =>
    new ControlledMaintenanceGate(new SharedMaintenanceControl(read));
  const refused = () => Promise.reject(firestoreError(7));
  /** A store whose reads pass (`open`) or fail like its writes. */
  const limiter = (consume = refused, open = false) =>
    new WpB2RateLimiter({
      check: open
        ? () => Promise.resolve({ allowed: true, windowStartMs: 0 })
        : refused,
      consume,
      release: refused
    } satisfies DurableRateLimitStore);
  const UNREADABLE: [string, () => Promise<unknown>][] = [
    ['the pause switch', () => gate(refused).assertAvailable()],
    ['the pause switch, before a staff read', () => gate(refused).readState()],
    ['a request limit', () => limiter().assertUnauthenticatedIp('192.0.2.1')],
    [
      'a sign-in limit',
      () =>
        limiter().authenticateAttempt(
          { ip: '192.0.2.1', identity: 'synthetic' },
          () => Promise.resolve()
        )
    ],
    [
      'a lookup limit',
      () => limiter().assertLookupAllowed('lookup', '192.0.2.1', 'phone')
    ],
    [
      'a lookup count',
      () =>
        limiter(refused, true).assertLookupAllowed(
          'lookup',
          '192.0.2.1',
          'phone'
        )
    ],
    [
      'an online booking limit',
      () => limiter().assertAnonymousIntakeAllowed('phone')
    ]
  ];

  it.each(UNREADABLE)(
    'counts a database that cannot be read for %s, and still answers 503',
    async (_name, work) => {
      const error = await thrownBy(work);
      const [, url, payload] = WRITES[0];
      const write = await request(error, 'POST', url, payload);
      expect(write).toMatchObject({
        status: 503,
        counted: [
          'wp-b4-booking-transaction-failure',
          'wp-b4-booking-write-failure',
          'wp-b4-http-5xx'
        ]
      });
      await app?.close();
      await expect(
        request(error, 'GET', '/v1/bookings/appointment_synthetic')
      ).resolves.toMatchObject({ status: 503, counted: ['wp-b4-http-5xx'] });
    }
  );

  it('counts nothing when requests only crowd one counter', async () => {
    const error = await thrownBy(() =>
      limiter(() =>
        Promise.reject(firestoreError(10))
      ).assertAnonymousIntakeAllowed('phone')
    );
    const [, url, payload] = WRITES[0];
    await expect(request(error, 'POST', url, payload)).resolves.toMatchObject({
      status: 503,
      counted: []
    });
  });

  it.each<[string, unknown]>([
    [
      'a pause',
      { underMaintenance: true, expiresAtUtc: '2099-01-01T00:00:00.000Z' }
    ],
    ['a switch nobody has set', undefined]
  ])('counts nothing for %s', async (_name, control) => {
    const error = await thrownBy(() =>
      gate(() => Promise.resolve(control)).assertAvailable()
    );
    const [, url, payload] = WRITES[0];
    await expect(request(error, 'POST', url, payload)).resolves.toMatchObject({
      status: 503,
      counted: []
    });
  });
});
