import 'reflect-metadata';

import { Module, RequestMethod } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication
} from '@nestjs/platform-fastify';
import {
  isRole,
  ROLES,
  transitionResultStatus,
  type Role
} from '@beauessence/domain';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { controllerRoutes } from '../../../../tests/helpers/controller-routes.js';
import type { AuthenticationContext } from '../auth/authentication-context.js';
import { InternalTestBookingAuthenticator } from '../internal-test-booking/internal-test-booking.authenticator.js';
import {
  INTERNAL_TEST_BOOKING_CLOCK,
  INTERNAL_TEST_BOOKING_SETTINGS
} from '../internal-test-booking/internal-test-booking.tokens.js';
import type { PatientDirectoryPort } from '../patients/patient-directory.js';
import {
  createRbacAppointmentPolicy,
  createScheduleAuthorizationPolicy
} from '../platform/authorization/rbac-appointment-policy.js';
import {
  AuthenticationRequiredError,
  AuthorizationDeniedError
} from '../platform/errors/api-error.js';
import { ApiExceptionFilter } from '../platform/errors/api-exception.filter.js';
import { WP_B2_RATE_LIMITER } from '../platform/runtime/wp-b2-rate-limiter.js';
import { ScheduleApplicationService } from '../schedule/schedule.application-service.js';
import {
  SCHEDULE_APPLICATION,
  ScheduleController
} from '../schedule/schedule.controller.js';
import type { ScheduleRepositoryPort } from '../schedule/schedule.repository-port.js';
import { AppointmentApplicationService } from './appointment.application-service.js';
import {
  APPOINTMENT_APPLICATION,
  APPOINTMENT_AUTHENTICATOR,
  AppointmentController
} from './appointment.controller.js';
import type { AppointmentRepositoryPort } from './appointment.repository-port.js';
import { firebaseModeGate } from '../../../../tests/helpers/firebase-mode-gate.js';

const NOW = '2029-11-15T09:00:00.000Z';
const STARTS_AT = '2029-11-21T04:00:00.000Z';
const OWNER = 'patient_001';
const OTHER_PATIENT = 'patient_002';
const APPOINTMENT_ID = 'appointment_001';

interface Route {
  /** As the controller declares it. */
  readonly route: string;
  /**
   * Pinned here, not read from the permission table: reading the table back
   * would pass if it were widened.
   */
  readonly allowed: readonly Role[];
  /**
   * A caller with no credential is the `patient` role without an identity, so
   * the public booking page can read the grid. Everything else refuses it.
   */
  readonly anonymous: 200 | 401 | 403;
  readonly body?: object;
  /** The service looks up the owner before it authorizes; nothing else runs. */
  readonly readsOwner?: true;
}

const MANAGERS: readonly Role[] = ['manager', 'system_admin'];
const COUNTER: readonly Role[] = [...MANAGERS, 'front_desk'];
const BOOKERS: readonly Role[] = [...COUNTER, 'patient'];

const KEY = { idempotencyKey: 'booking_route_0001' };
const ONE = '/bookings/:appointmentId';
const ROUTES: readonly Route[] = [
  {
    route: 'POST /bookings',
    allowed: BOOKERS,
    anonymous: 403,
    body: {
      ...KEY,
      slotId: 'slot_001',
      serviceId: 'service_consult',
      bookingKind: 'initial',
      onBehalfPatientId: OWNER
    }
  },
  { route: 'GET /bookings', allowed: BOOKERS, anonymous: 401 },
  { route: `GET ${ONE}`, allowed: BOOKERS, anonymous: 403, readsOwner: true },
  {
    route: `POST ${ONE}/cancel`,
    allowed: BOOKERS,
    anonymous: 403,
    body: KEY,
    readsOwner: true
  },
  {
    route: `POST ${ONE}/reschedule`,
    allowed: BOOKERS,
    anonymous: 403,
    body: { ...KEY, targetSlotId: 'slot_002' },
    readsOwner: true
  },
  {
    route: `POST ${ONE}/arrive`,
    allowed: COUNTER,
    anonymous: 403,
    body: KEY
  },
  {
    route: `POST ${ONE}/complete`,
    allowed: COUNTER,
    anonymous: 403,
    body: KEY
  },
  {
    route: `POST ${ONE}/complete-without-card`,
    allowed: COUNTER,
    anonymous: 403,
    body: KEY
  },
  {
    route: `POST ${ONE}/nhi-card`,
    allowed: COUNTER,
    anonymous: 403,
    body: { ...KEY, nhiCardMissing: true }
  },
  {
    route: `POST ${ONE}/no-show`,
    allowed: COUNTER,
    anonymous: 403,
    body: KEY
  },
  {
    route: `POST ${ONE}/correct-no-show`,
    allowed: MANAGERS,
    anonymous: 403,
    body: {
      ...KEY,
      restoreTo: 'confirmed',
      reasonCode: 'no_show_staff_error'
    }
  },
  {
    route: `POST ${ONE}/arrival-correction`,
    allowed: MANAGERS,
    anonymous: 403,
    body: { ...KEY, reasonCode: 'arrival_wrong_patient' }
  },
  {
    route: `POST ${ONE}/notes`,
    allowed: COUNTER,
    anonymous: 403,
    body: { ...KEY, noteTags: ['same_day'], noteText: '' }
  },
  {
    route: `POST ${ONE}/follow-up`,
    allowed: [...COUNTER, 'consultant'],
    anonymous: 403,
    body: { ...KEY, decision: 'not_required' },
    readsOwner: true
  },
  {
    route: `POST ${ONE}/consultant`,
    allowed: COUNTER,
    anonymous: 403,
    body: { ...KEY, consultantId: 'consultant_001' }
  },
  {
    route: `POST ${ONE}/patient-flag`,
    allowed: MANAGERS,
    anonymous: 403,
    body: { ...KEY, flagged: true, reason: '常遲到' }
  },
  {
    route: `POST ${ONE}/identity-review`,
    allowed: COUNTER,
    anonymous: 403,
    body: {
      ...KEY,
      outcome: 'not_same_person',
      reasonCode: 'identity_never_visited'
    }
  },
  {
    route: `POST ${ONE}/delete`,
    allowed: MANAGERS,
    anonymous: 403,
    body: { ...KEY, reasonCode: 'duplicate_record' }
  },
  { route: 'GET /slots', allowed: BOOKERS, anonymous: 200 },
  { route: 'GET /schedule', allowed: BOOKERS, anonymous: 200 },
  {
    route: 'POST /schedule/publish',
    allowed: MANAGERS,
    anonymous: 403,
    body: {
      ...KEY,
      expectedVersion: 0,
      schedule: {
        timeZone: 'Asia/Taipei',
        weeklyAvailability: [],
        dateExceptions: []
      }
    }
  }
];

/** Every storage call of the current request, by method name. */
const calls: string[] = [];
function recorded<T extends object>(port: T): T {
  return new Proxy(port, {
    get(target, name) {
      const member = target[name as keyof T];
      if (typeof member !== 'function')
        throw new Error(`Unexpected storage access ${String(name)}.`);
      return (...args: unknown[]): unknown => {
        calls.push(String(name));
        return (member as (...input: unknown[]) => unknown)(...args);
      };
    }
  });
}

const RECORD = {
  appointmentId: APPOINTMENT_ID,
  patientId: OWNER,
  slotId: 'slot_001',
  bookingKind: 'initial',
  status: 'confirmed',
  startsAt: STARTS_AT
} as const;
const WRITTEN = { appointmentId: APPOINTMENT_ID, replayed: false } as const;
const bookings = recorded<Partial<AppointmentRepositoryPort>>({
  read: () => Promise.resolve(RECORD),
  reserve: () => Promise.resolve({ ...WRITTEN, startsAt: STARTS_AT }),
  reschedule: () => Promise.resolve({ ...WRITTEN, startsAt: STARTS_AT }),
  transition: (request) =>
    Promise.resolve({
      ...WRITTEN,
      status: transitionResultStatus(request.transition)
    }),
  correctNoShow: (request) =>
    Promise.resolve({ ...WRITTEN, status: request.restoreTo }),
  correctArrival: () => Promise.resolve({ ...WRITTEN, status: 'confirmed' }),
  setNhiCardMissing: ({ nhiCardMissing }) =>
    Promise.resolve({ ...WRITTEN, nhiCardMissing }),
  updateNotes: ({ noteTags, noteText }) =>
    Promise.resolve({ ...WRITTEN, noteTags, noteText }),
  recordFollowUp: ({ decision }) =>
    Promise.resolve({ ...WRITTEN, decision, dueAt: null }),
  assignConsultant: ({ consultantId }) =>
    Promise.resolve({ ...WRITTEN, consultantId }),
  setPatientFlag: ({ flagged }) => Promise.resolve({ ...WRITTEN, flagged }),
  resolveIdentityReview: () => Promise.resolve(WRITTEN),
  deleteAppointment: () =>
    Promise.resolve({ ...WRITTEN, auditEventId: 'audit_001' })
}) as AppointmentRepositoryPort;
const directory = recorded<Partial<PatientDirectoryPort>>({
  listClinic: () => Promise.resolve({ records: [RECORD] }),
  listByPatient: () => Promise.resolve({ records: [RECORD] }),
  readContacts: () => Promise.resolve(new Map()),
  prepareIntake: (intake) => Promise.resolve({ patientId: OWNER, intake })
}) as PatientDirectoryPort;
const schedules = recorded<ScheduleRepositoryPort>({
  readPublished: () =>
    Promise.resolve({ publishedVersion: 0, publishedAt: null, schedule: null }),
  listOccupiedSlots: () => Promise.resolve([]),
  publish: () =>
    Promise.resolve({
      publishedVersion: 1,
      publishedAt: NOW,
      slotCount: 0,
      replayed: false
    })
});

// The real authenticator reads the credential. A staff cookie is
// "<role>.<actorId>", "bad" is unverifiable, and a patient return session is
// "session_<patientId>".
const authenticator = new InternalTestBookingAuthenticator(
  {
    authenticate: (cookie: string) => {
      const [actorRole = '', actorId = ''] = cookie.split('.');
      return cookie === 'bad'
        ? Promise.reject(new AuthenticationRequiredError())
        : Promise.resolve({ actorId, actorRole, sessionId: `s_${actorId}` });
    },
    assertCsrf: (_session: string, csrf: string) =>
      csrf === 'csrf-ok'
        ? Promise.resolve()
        : Promise.reject(new AuthenticationRequiredError())
  } as never,
  {} as never,
  {
    readReturnSession: (session: string) =>
      Promise.resolve(session.replace('session_', ''))
  } as never,
  () => NOW
);

/** As `InternalTestBookingModule` resolves it. */
function resolveRole(context: AuthenticationContext): Role {
  if (!isRole(context.actorRole)) throw new AuthorizationDeniedError();
  return context.actorRole;
}
const clock = { nowUtc: () => NOW };
const ids = { next: () => APPOINTMENT_ID };

@Module({
  controllers: [AppointmentController, ScheduleController],
  providers: [
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
    { provide: APPOINTMENT_AUTHENTICATOR, useValue: authenticator },
    {
      provide: APPOINTMENT_APPLICATION,
      useFactory: () =>
        new AppointmentApplicationService(
          bookings,
          createRbacAppointmentPolicy(resolveRole),
          ids,
          clock,
          ids,
          directory,
          undefined,
          firebaseModeGate('reauth_token_alpha')
        )
    },
    {
      provide: SCHEDULE_APPLICATION,
      useFactory: () =>
        new ScheduleApplicationService(
          schedules,
          createScheduleAuthorizationPolicy(resolveRole),
          clock,
          ids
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
    { provide: INTERNAL_TEST_BOOKING_CLOCK, useValue: clock },
    {
      provide: WP_B2_RATE_LIMITER,
      useValue: {
        authenticateAttempt: (_i: unknown, verify: () => Promise<unknown>) =>
          verify(),
        assertRequest: () => Promise.resolve()
      }
    }
  ]
})
class BookingRoutesHarnessModule {}

let app: NestFastifyApplication;
beforeAll(async () => {
  app = await NestFactory.create<NestFastifyApplication>(
    BookingRoutesHarnessModule,
    new FastifyAdapter({ logger: false }),
    { logger: false }
  );
  await app.init();
});
afterAll(async () => {
  await app?.close();
});
beforeEach(() => {
  calls.length = 0;
});

const staff = (cookie: string): Record<string, string> => ({
  cookie: `__session=${cookie}`,
  'x-csrf-token': 'csrf-ok',
  // Only the deletion looks at it.
  'x-reauth-id-token': 'reauth_token_alpha'
});
const patient = (patientId: string): Record<string, string> => ({
  'x-return-session': `session_${patientId}`
});
const credentials = (role: string): Record<string, string> =>
  role === 'patient' ? patient(OWNER) : staff(`${role}.actor_001`);

async function call(
  { route, body }: Pick<Route, 'route' | 'body'>,
  headers: Record<string, string> = {}
): Promise<number> {
  const [method, path] = route.split(' ') as ['GET' | 'POST', string];
  const response = await app.inject({
    method,
    url: path.replace(':appointmentId', APPOINTMENT_ID),
    headers,
    ...(body === undefined ? {} : { payload: body })
  });
  return response.statusCode;
}
const success = ({ route }: Route) => (route.startsWith('GET') ? 200 : 201);
const ownerLookup = ({ readsOwner }: Route) => (readsOwner ? ['read'] : []);

describe('booking and schedule routes: coverage', () => {
  it('lists every route of both controllers', () => {
    expect(ROUTES.map((item) => item.route).sort()).toEqual(
      [AppointmentController, ScheduleController]
        .flatMap((controller) => controllerRoutes(controller, RequestMethod))
        .sort()
    );
  });
});

describe('booking and schedule routes: authentication', () => {
  it.each(ROUTES)(
    '$route answers $anonymous without a credential',
    async (route) => {
      expect(await call(route)).toBe(route.anonymous);
      if (route.anonymous !== 200) expect(calls).toEqual(ownerLookup(route));
    }
  );

  it.each(ROUTES)(
    '$route rejects an unverifiable session (401)',
    async (route) => {
      expect(await call(route, staff('bad'))).toBe(401);
      expect(calls).toEqual([]);
    }
  );

  it.each(ROUTES.filter(({ route }) => route.startsWith('POST')))(
    '$route rejects a staff session without a CSRF token (401)',
    async (route) => {
      const { cookie } = staff('manager.actor_001');
      expect(await call(route, { cookie: cookie! })).toBe(401);
      expect(calls).toEqual([]);
    }
  );
});

describe('booking and schedule routes: role authorization', () => {
  it.each(
    ROUTES.flatMap((route) =>
      [...ROLES.filter((role) => !route.allowed.includes(role)), 'unknown'].map(
        (role) => ({ ...route, role })
      )
    )
  )('$route forbids $role (403)', async ({ role, ...route }) => {
    expect(await call(route, credentials(role))).toBe(403);
    expect(calls).toEqual(ownerLookup(route));
  });

  it.each(
    ROUTES.flatMap((route) => route.allowed.map((role) => ({ ...route, role })))
  )('$route accepts $role', async ({ role, ...route }) => {
    expect(await call(route, credentials(role))).toBe(success(route));
    expect(calls).not.toEqual([]);
  });
});

describe('booking routes: a patient from before the system (OWNER-ANSWERS-2026-12-17)', () => {
  const route: Pick<Route, 'route' | 'body'> = {
    route: 'POST /bookings',
    body: {
      ...KEY,
      slotId: 'slot_001',
      serviceId: 'service_consult',
      bookingKind: 'follow_up',
      intake: {
        name: '合成患者甲',
        phone: '0912000001',
        birthDate: '--01-15',
        nationality: 'domestic'
      },
      preLaunchPatient: true
    }
  };

  it.each(COUNTER)('accepts %s', async (role) => {
    expect(await call(route, credentials(role))).toBe(201);
    expect(calls).toEqual(['prepareIntake', 'reserve']);
  });

  it.each(
    [...ROLES.filter((role) => !COUNTER.includes(role)), 'unknown'].map(
      (role) => ({ role })
    )
  )('forbids $role before any storage is touched (403)', async ({ role }) => {
    expect(await call(route, credentials(role))).toBe(403);
    expect(calls).toEqual([]);
  });

  it('forbids a caller with no credential (403)', async () => {
    expect(await call(route)).toBe(403);
    expect(calls).toEqual([]);
  });

  it.each([
    ['an initial booking', { bookingKind: 'initial' }],
    ['no intake', { intake: undefined }],
    ['an existing patient id', { onBehalfPatientId: OWNER }],
    ['a value other than true', { preLaunchPatient: false }]
  ])('rejects %s as invalid (400)', async (_name, patch) => {
    expect(
      await call(
        { ...route, body: { ...route.body, ...patch } },
        credentials('front_desk')
      )
    ).toBe(400);
    expect(calls).toEqual([]);
  });
});

describe("booking routes: another patient's booking", () => {
  it.each(
    ROUTES.filter(
      ({ route, allowed }) =>
        allowed.includes('patient') &&
        (route === 'POST /bookings' || route.includes(':appointmentId'))
    )
  )('$route forbids a patient who does not own it (403)', async (route) => {
    expect(await call(route, patient(OTHER_PATIENT))).toBe(403);
    expect(calls).toEqual(ownerLookup(route));
  });

  it('GET /bookings?scope=clinic is forbidden to a patient (403)', async () => {
    expect(
      await call({ route: 'GET /bookings?scope=clinic' }, patient(OWNER))
    ).toBe(403);
    expect(calls).toEqual([]);
  });
});
