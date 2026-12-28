import { describe, expect, it } from 'vitest';
import {
  OPERATIONAL_ROLES,
  STAFF_ABSOLUTE_SESSION_MS
} from '@beauessence/domain';

import { CalendarPilotSessionController } from './calendar-pilot-session.controller.js';
import {
  CALENDAR_PILOT_COOKIE,
  calendarPilotSessionClearCookie,
  calendarPilotSessionSetCookie,
  isCalendarPilotSessionActive,
  readCalendarPilotSessionCookie,
  roleForCalendarPilotEmail,
  tokenHasTotpSecondFactor,
  CalendarPilotSessionService
} from './calendar-pilot-session.js';
import {
  AuthenticationRequiredError,
  DisabledAccountError,
  ServiceUnavailableError
} from '../platform/errors/api-error.js';
import {
  InMemoryDurableRateLimitStore,
  type DurableRateLimitRecord
} from '../platform/runtime/durable-rate-limit-store.js';
import { WpB2RateLimiter } from '../platform/runtime/wp-b2-rate-limiter.js';

function parseSetCookie(header: string): {
  readonly name: string;
  readonly value: string;
  readonly attributes: Readonly<Record<string, string | true>>;
} {
  const [pair, ...parts] = header.split(';').map((item) => item.trim());
  const separator = pair.indexOf('=');
  const attributes: Record<string, string | true> = {};
  for (const part of parts) {
    const index = part.indexOf('=');
    if (index === -1) attributes[part.toLowerCase()] = true;
    else attributes[part.slice(0, index).toLowerCase()] = part.slice(index + 1);
  }
  return {
    name: pair.slice(0, separator),
    value: pair.slice(separator + 1),
    attributes
  };
}

function expectLockedSessionCookieScope(
  attributes: Readonly<Record<string, string | true>>
): void {
  expect(attributes['secure']).toBe(true);
  expect(attributes['httponly']).toBe(true);
  expect(attributes['path']).toBe('/');
  expect(attributes['samesite']).toBe('Strict');
  expect(attributes['domain']).toBeUndefined();
}

describe('CAL-PILOT session policy', () => {
  it('maps only exact normalized allowlisted accounts', () => {
    const environment = {
      CALENDAR_PILOT_MANAGER_EMAILS: ' Pilot.Manager@example.com ',
      CALENDAR_PILOT_FRONT_DESK_EMAILS: 'desk@example.com'
    };
    expect(
      roleForCalendarPilotEmail('pilot.manager@example.com', environment)
    ).toBe('manager');
    expect(roleForCalendarPilotEmail('desk@example.com', environment)).toBe(
      'front_desk'
    );
    expect(
      roleForCalendarPilotEmail('other@example.com', environment)
    ).toBeUndefined();
  });

  it('maps the maintainer allowlist to system_admin (MAINTAINER-ROLE-2026-12-15)', () => {
    const environment = {
      CALENDAR_PILOT_MANAGER_EMAILS: 'pilot.manager@example.com',
      CALENDAR_PILOT_FRONT_DESK_EMAILS: 'desk@example.com',
      CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS: ' Maintainer@example.com '
    };
    expect(
      roleForCalendarPilotEmail('maintainer@example.com', environment)
    ).toBe('system_admin');
    expect(
      roleForCalendarPilotEmail('pilot.manager@example.com', environment)
    ).toBe('manager');
    expect(roleForCalendarPilotEmail('desk@example.com', environment)).toBe(
      'front_desk'
    );
  });

  it.each([undefined, '', ' , '])(
    'has no maintainer when the maintainer allowlist is %j',
    (maintainers) => {
      const environment = {
        CALENDAR_PILOT_MANAGER_EMAILS: 'pilot.manager@example.com',
        CALENDAR_PILOT_FRONT_DESK_EMAILS: 'desk@example.com',
        CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS: maintainers
      };
      expect(
        roleForCalendarPilotEmail('maintainer@example.com', environment)
      ).toBeUndefined();
      expect(
        roleForCalendarPilotEmail('pilot.manager@example.com', environment)
      ).toBe('manager');
      expect(roleForCalendarPilotEmail('desk@example.com', environment)).toBe(
        'front_desk'
      );
    }
  );

  it.each([
    [
      'manager and front desk',
      'CALENDAR_PILOT_MANAGER_EMAILS',
      'CALENDAR_PILOT_FRONT_DESK_EMAILS'
    ],
    [
      'manager and maintainer',
      'CALENDAR_PILOT_MANAGER_EMAILS',
      'CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS'
    ],
    [
      'front desk and maintainer',
      'CALENDAR_PILOT_FRONT_DESK_EMAILS',
      'CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS'
    ]
  ])(
    'refuses only the address that is on the %s lists',
    (_label, first, second) => {
      const environment: NodeJS.ProcessEnv = {
        CALENDAR_PILOT_MANAGER_EMAILS: 'pilot.manager@example.com',
        CALENDAR_PILOT_FRONT_DESK_EMAILS: 'desk@example.com',
        CALENDAR_PILOT_SYSTEM_ADMIN_EMAILS: 'maintainer@example.com'
      };
      environment[first] = `${environment[first] ?? ''},Shared@example.com`;
      environment[second] = `${environment[second] ?? ''}, shared@example.com `;
      for (const email of ['shared@example.com', ' SHARED@example.com '])
        expect(() => roleForCalendarPilotEmail(email, environment)).toThrow(
          AuthenticationRequiredError
        );
      // OWNER-ANSWERS-2026-12-28: one wrong address must not stop everybody.
      for (const [email, role] of [
        ['pilot.manager@example.com', 'manager'],
        ['desk@example.com', 'front_desk'],
        ['maintainer@example.com', 'system_admin'],
        ['somebody.else@example.com', undefined],
        [undefined, undefined]
      ] as const)
        expect(roleForCalendarPilotEmail(email, environment)).toBe(role);
    }
  );

  it('requires the TOTP second factor claim', () => {
    expect(
      tokenHasTotpSecondFactor({
        firebase: { sign_in_second_factor: 'totp' }
      } as never)
    ).toBe(true);
    expect(tokenHasTotpSecondFactor({ firebase: {} } as never)).toBe(false);
    expect(
      tokenHasTotpSecondFactor({
        firebase: {
          sign_in_second_factor: 'phone',
          enrolled_factors: [{ factorId: 'totp' }]
        }
      } as never)
    ).toBe(false);
  });

  it.each([undefined, null, [], 123, 'malformed-claims'])(
    'treats malformed Firebase claims as no TOTP proof (%j)',
    (firebase) => {
      expect(tokenHasTotpSecondFactor({ firebase } as never)).toBe(false);
    }
  );

  it('enforces absolute, disabled and revocation boundaries without idle expiry', () => {
    const issuedAt = '2026-08-28T00:00:00.000Z';
    const issuedMs = Date.parse(issuedAt);
    const record = {
      actorId: 'user_001',
      actorRole: 'manager' as const,
      csrfHash: '00',
      createdAt: issuedAt,
      lastSeenAt: issuedAt,
      expiresAt: new Date(issuedMs + STAFF_ABSOLUTE_SESSION_MS).toISOString(),
      revokedAt: null
    };
    expect(
      isCalendarPilotSessionActive(
        {
          ...record,
          lastSeenAt: new Date(
            issuedMs + STAFF_ABSOLUTE_SESSION_MS - 60_000
          ).toISOString()
        },
        'user_001',
        'manager',
        new Date(issuedMs + STAFF_ABSOLUTE_SESSION_MS - 1_000).toISOString()
      )
    ).toBe(true);
    expect(
      isCalendarPilotSessionActive(
        record,
        'user_001',
        'manager',
        new Date(issuedMs + STAFF_ABSOLUTE_SESSION_MS).toISOString()
      )
    ).toBe(false);
    expect(
      isCalendarPilotSessionActive(
        {
          ...record,
          expiresAt: new Date(
            issuedMs + STAFF_ABSOLUTE_SESSION_MS + 3_600_000
          ).toISOString()
        },
        'user_001',
        'manager',
        new Date(issuedMs + STAFF_ABSOLUTE_SESSION_MS).toISOString()
      )
    ).toBe(false);
    // STAFF-SESSION-12H-2026-10-03: an untouched session stays active until
    // the absolute limit; 30 minutes of inactivity no longer logs staff out.
    expect(
      isCalendarPilotSessionActive(
        record,
        'user_001',
        'manager',
        new Date(issuedMs + 30 * 60 * 1000).toISOString()
      )
    ).toBe(true);
    expect(
      isCalendarPilotSessionActive(
        record,
        'user_001',
        'manager',
        new Date(issuedMs + 60_000).toISOString(),
        true
      )
    ).toBe(false);
    expect(
      isCalendarPilotSessionActive(
        {
          ...record,
          revokedAt: new Date(issuedMs + 60_000).toISOString()
        },
        'user_001',
        'manager',
        new Date(issuedMs + 120_000).toISOString()
      )
    ).toBe(false);
  });
});

describe('CAL-PILOT active-session UTC admission', () => {
  const record = {
    actorId: 'synthetic-session-utc',
    actorRole: OPERATIONAL_ROLES[0],
    csrfHash: '00',
    createdAt: '2028-02-29T18:00:00.000Z',
    lastSeenAt: '2028-02-29T18:00:00.000Z',
    expiresAt: '2028-03-01T06:00:00.000Z',
    revokedAt: null
  };
  const now = '2028-03-01T01:00:00.000Z';

  it.each([
    ['seconds', ''],
    ['milliseconds', '.000'],
    ['sub-millisecond precision', '.123456789']
  ])('accepts canonical UTC with %s', (_label, fraction) => {
    const issuedAt = `2028-02-29T18:00:00${fraction}Z`;
    expect(
      isCalendarPilotSessionActive(
        {
          ...record,
          createdAt: issuedAt,
          lastSeenAt: issuedAt,
          expiresAt: `2028-03-01T06:00:00${fraction}Z`
        },
        record.actorId,
        record.actorRole,
        `2028-03-01T01:00:00${fraction}Z`
      )
    ).toBe(true);
  });

  it.each([
    ['now', '2028-03-01T01:00:00+00:00'],
    ['now', '2028-03-01t01:00:00z'],
    ['now', '2028-02-30T01:00:00.000Z'],
    ['now', 'March 1, 2028 01:00:00 GMT'],
    ['now', ''],
    ['createdAt', '2028-02-29T18:00:00+00:00'],
    ['createdAt', '2028-02-29t18:00:00z'],
    ['createdAt', '2028-02-30T00:00:00.000Z'],
    ['createdAt', 'February 29, 2028 18:00:00 GMT'],
    ['createdAt', ''],
    ['lastSeenAt', '2028-02-29T18:00:00+00:00'],
    ['lastSeenAt', '2028-02-29t18:00:00z'],
    ['lastSeenAt', '2028-02-30T00:00:00.000Z'],
    ['lastSeenAt', 'February 29, 2028 18:00:00 GMT'],
    ['lastSeenAt', ''],
    ['expiresAt', '2028-03-01T06:00:00+00:00'],
    ['expiresAt', '2028-03-01t06:00:00z'],
    ['expiresAt', '2028-02-30T06:00:00.000Z'],
    ['expiresAt', 'March 1, 2028 06:00:00 GMT'],
    ['expiresAt', '']
  ] as const)('denies noncanonical %s=%s', (field, value) => {
    expect(
      isCalendarPilotSessionActive(
        field === 'now' ? record : { ...record, [field]: value },
        record.actorId,
        record.actorRole,
        field === 'now' ? value : now
      )
    ).toBe(false);
  });
});

describe('CAL-PILOT session check when the sign-in service answers with an error', () => {
  const NOW = '2030-10-01T01:00:00.000Z';
  const EMAIL = 'staff.fixture@example.test';

  /** Runs one session check behind the real limiter and keeps its counters. */
  async function check(call: 'verifySessionCookie' | 'getUser', cause: Error) {
    const counts = new Map<string, DurableRateLimitRecord>();
    const limiter = new WpB2RateLimiter(
      new InMemoryDurableRateLimitStore(counts),
      { now: () => Date.parse(NOW) }
    );
    const auth = {
      verifySessionCookie: () =>
        Promise.resolve({
          uid: 'opaque_staff_fixture',
          email: EMAIL,
          email_verified: true,
          auth_time: Date.parse(NOW) / 1000,
          firebase: {
            sign_in_provider: 'google.com',
            sign_in_second_factor: 'totp'
          }
        }),
      getUser: () => Promise.resolve({ disabled: false }),
      [call]: () => Promise.reject(cause)
    };
    const service = new CalendarPilotSessionService(
      auth as never,
      {} as never,
      { CALENDAR_PILOT_MANAGER_EMAILS: EMAIL }
    );
    const failure: unknown = await limiter
      .authenticateAttempt({ ip: '192.0.2.1', identity: 'opaque' }, () =>
        service.authenticate('opaque_cookie', NOW)
      )
      .then(
        () => undefined,
        (error: unknown) => error
      );
    return { failure, counted: [...counts.keys()] };
  }

  const sdkError = (code?: string, message = 'opaque_message') =>
    Object.assign(new Error(message), code === undefined ? {} : { code });
  const CALLS = ['verifySessionCookie', 'getUser'] as const;
  const FAILURE_BUCKET = 'lookup_or_auth_failure:auth:opaque:192.0.2.1';

  it.each(
    CALLS.flatMap((call) =>
      [
        'auth/internal-error',
        'app/network-error',
        'app/network-timeout',
        'auth/insufficient-permission',
        undefined
      ].map((code) => [call, code] as const)
    )
  )(
    'answers 503 and counts no failure when %s fails with %s',
    async (call, code) => {
      const { failure, counted } = await check(call, sdkError(code));
      expect(failure).toBeInstanceOf(ServiceUnavailableError);
      expect(counted).toEqual([]);
    }
  );

  it.each(
    CALLS.flatMap((call) =>
      [
        'auth/session-cookie-expired',
        'auth/session-cookie-revoked',
        'auth/invalid-session-cookie',
        'auth/id-token-expired',
        'auth/id-token-revoked',
        'auth/invalid-id-token',
        'auth/argument-error',
        'auth/user-not-found'
      ].map((code) => [call, code] as const)
    )
  )(
    'answers 401 and counts the failure when %s refuses with %s',
    async (call, code) => {
      const { failure, counted } = await check(call, sdkError(code));
      expect(failure).toBeInstanceOf(AuthenticationRequiredError);
      expect(failure).not.toBeInstanceOf(DisabledAccountError);
      expect(counted).toContain(FAILURE_BUCKET);
    }
  );

  it.each([
    ['verifySessionCookie', 'AuthenticationRequiredError'],
    ['getUser', 'DisabledAccountError']
  ] as const)(
    'refuses a disabled account reported by %s as %s and counts it',
    async (call, name) => {
      const { failure, counted } = await check(
        call,
        sdkError('auth/user-disabled')
      );
      expect(failure).toBeInstanceOf(AuthenticationRequiredError);
      expect(failure).toHaveProperty('name', name);
      expect(counted).toContain(FAILURE_BUCKET);
    }
  );

  // firebase-admin reports these with the code of a refused cookie.
  it.each([
    'Error fetching public keys for Google certs: opaque_body',
    'Error while making request: opaque_cause. Error code: ENOTFOUND'
  ])(
    'answers 503 when the public keys cannot be downloaded (%s)',
    async (message) => {
      const { failure, counted } = await check(
        'verifySessionCookie',
        sdkError('auth/argument-error', message)
      );
      expect(failure).toBeInstanceOf(ServiceUnavailableError);
      expect(counted).toEqual([]);
    }
  );

  // The SDK's cookie decoder raises these itself, without a code.
  it.each([
    new SyntaxError('opaque_message'),
    new TypeError('opaque_message'),
    new RangeError('opaque_message')
  ])(
    'answers 401 and counts the failure when the cookie cannot be decoded (%s)',
    async (cause) => {
      const { failure, counted } = await check('verifySessionCookie', cause);
      expect(failure).toBeInstanceOf(AuthenticationRequiredError);
      expect(counted).toContain(FAILURE_BUCKET);
    }
  );

  it('answers 401 when a refusal only quotes such a message', async () => {
    const { failure } = await check(
      'verifySessionCookie',
      sdkError(
        'auth/argument-error',
        'Firebase session cookie has incorrect "aud" (audience) claim. ' +
          'Expected "a" but got "Error while making request: ".'
      )
    );
    expect(failure).toBeInstanceOf(AuthenticationRequiredError);
  });
});

describe('CAL-PILOT Hosting-forwarded session cookie contract', () => {
  it('uses exactly __session as the runtime cookie name', () => {
    expect(CALENDAR_PILOT_COOKIE).toBe('__session');
  });

  it('POST session Set-Cookie uses __session with locked attributes', async () => {
    const reply = {
      value: '',
      header(_name: string, next: string) {
        this.value = next;
      }
    };
    const sessions = {
      create: () =>
        Promise.resolve({
          cookieName: CALENDAR_PILOT_COOKIE,
          cookieValue: 'opaque-session',
          cookieMaxAgeSeconds: 28_800,
          csrfToken: 'csrf-token',
          authentication: { actorId: 'user_001', actorRole: 'manager' }
        })
    } as Pick<CalendarPilotSessionService, 'create'>;
    await new CalendarPilotSessionController(
      sessions as CalendarPilotSessionService,
      {
        authenticateAttempt: (
          _input: unknown,
          verify: () => Promise<unknown>
        ) => verify(),
        assertUnauthenticatedIp: async () => {},
        assertIdentifiedWrite: async () => {}
      } as never
    ).create({ idToken: 'x'.repeat(100) }, reply, {
      headers: { 'content-type': 'application/json' },
      ip: '127.0.0.1'
    });
    expect(reply.value).toBe(
      calendarPilotSessionSetCookie('opaque-session', 28_800)
    );
    expect(reply.value).not.toMatch(/Domain=/i);
    expect(reply.value).not.toContain('__Host-cal-pilot');
    const cookie = parseSetCookie(reply.value);
    expect(cookie.name).toBe('__session');
    expect(cookie.value).toBe(encodeURIComponent('opaque-session'));
    expect(cookie.attributes['max-age']).toBe('28800');
    expectLockedSessionCookieScope(cookie.attributes);
  });

  it('rejects a session create output that violates the response contract', async () => {
    const reply = { header: () => undefined };
    const sessions = {
      create: () =>
        Promise.resolve({
          cookieName: CALENDAR_PILOT_COOKIE,
          cookieValue: 'opaque-session',
          cookieMaxAgeSeconds: 28_800,
          csrfToken: 'csrf-token',
          authentication: { actorId: 'user_001', actorRole: 'unknown_role' }
        })
    };
    await expect(
      new CalendarPilotSessionController(
        sessions as unknown as CalendarPilotSessionService,
        {
          authenticateAttempt: (
            _input: unknown,
            verify: () => Promise<unknown>
          ) => verify(),
          assertUnauthenticatedIp: async () => {},
          assertIdentifiedWrite: async () => {}
        } as never
      ).create({ idToken: 'x'.repeat(100) }, reply, {
        headers: { 'content-type': 'application/json' },
        ip: '127.0.0.1'
      })
    ).rejects.toThrow('Invalid application response.');
  });

  it('accepts only the __session cookie on authenticated requests', () => {
    expect(readCalendarPilotSessionCookie('__session=live-session')).toBe(
      'live-session'
    );
    expect(
      readCalendarPilotSessionCookie(
        '__Host-cal-pilot=stale-session; other=1; __session=live-session'
      )
    ).toBe('live-session');
    expect(
      readCalendarPilotSessionCookie(['other=1', '__session=from-array'])
    ).toBe('from-array');
  });

  it('does not treat the old __Host-cal-pilot cookie as authentication', () => {
    expect(
      readCalendarPilotSessionCookie('__Host-cal-pilot=stale-session')
    ).toBeUndefined();
    expect(
      readCalendarPilotSessionCookie(
        '__Host-cal-pilot=stale-session; session=not-it'
      )
    ).toBeUndefined();
    expect(
      calendarPilotSessionSetCookie('opaque-session', 28_800)
    ).not.toContain('__Host-cal-pilot');
  });

  it('clears logout with the same __session name and security attributes', async () => {
    const reply = {
      value: '',
      header(_name: string, next: string) {
        this.value = next;
      }
    };
    let revoked: string | undefined;
    const sessions = {
      revoke: (cookieValue: string) => {
        revoked = cookieValue;
        return Promise.resolve();
      }
    } as Pick<CalendarPilotSessionService, 'revoke'>;
    await new CalendarPilotSessionController(
      sessions as CalendarPilotSessionService
    ).destroy('__session=live-session; __Host-cal-pilot=stale-session', reply);
    expect(revoked).toBe('live-session');
    expect(reply.value).toBe(calendarPilotSessionClearCookie());
    expect(reply.value).not.toMatch(/Domain=/i);
    const cookie = parseSetCookie(reply.value);
    expect(cookie.name).toBe('__session');
    expect(cookie.value).toBe('');
    expect(cookie.attributes['max-age']).toBe('0');
    expectLockedSessionCookieScope(cookie.attributes);
  });
});

describe('isolated C1 staff client-config authDomain', () => {
  const previous = {
    apiKey: process.env['CALENDAR_PILOT_FIREBASE_WEB_API_KEY'],
    authDomain: process.env['CALENDAR_PILOT_FIREBASE_AUTH_DOMAIN'],
    projectId: process.env['GOOGLE_CLOUD_PROJECT']
  };

  function restoreEnv(): void {
    restoreOne('CALENDAR_PILOT_FIREBASE_WEB_API_KEY', previous.apiKey);
    restoreOne('CALENDAR_PILOT_FIREBASE_AUTH_DOMAIN', previous.authDomain);
    restoreOne('GOOGLE_CLOUD_PROJECT', previous.projectId);
  }

  function restoreOne(name: string, value: string | undefined): void {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  it('returns the authorized isolated preview host and rejects firebaseapp.com', () => {
    const controllerIn = (stepUpMode: 'firebase' | 'server') =>
      new CalendarPilotSessionController({
        stepUpMode
      } as CalendarPilotSessionService);
    const controller = controllerIn('firebase');
    try {
      process.env['CALENDAR_PILOT_FIREBASE_WEB_API_KEY'] = 'synthetic-api-key';
      process.env['GOOGLE_CLOUD_PROJECT'] = 'beauessence-clinic-stg-c1a01';
      process.env['CALENDAR_PILOT_FIREBASE_AUTH_DOMAIN'] =
        'beauessence-clinic-stg-c1a01.web.app';
      expect(controller.clientConfig()).toEqual({
        apiKey: 'synthetic-api-key',
        authDomain: 'beauessence-clinic-stg-c1a01.web.app',
        projectId: 'beauessence-clinic-stg-c1a01',
        loginSecondFactor: 'firebase'
      });
      // Once the server checks a code itself, signing in asks for Google only.
      expect(controllerIn('server').clientConfig()).toMatchObject({
        loginSecondFactor: 'none'
      });
      process.env['CALENDAR_PILOT_FIREBASE_AUTH_DOMAIN'] =
        'beauessence-clinic-stg-c1a01.firebaseapp.com';
      expect(() => controller.clientConfig()).toThrow(
        AuthenticationRequiredError
      );
    } finally {
      restoreEnv();
    }
  });
});
