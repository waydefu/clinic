import { describe, expect, it, vi } from 'vitest';
import { STAFF_ABSOLUTE_SESSION_MS } from '@beauessence/domain';
import {
  CalendarPilotSessionService,
  roleForCalendarPilotEmail
} from './calendar-pilot-session.js';
import { CalendarPilotSessionController } from './calendar-pilot-session.controller.js';
import {
  AuthenticationRequiredError,
  RateLimitedError
} from '../platform/errors/api-error.js';
import { InternalTestBookingAuthenticator } from '../internal-test-booking/internal-test-booking.authenticator.js';

const NOW = '2026-10-01T00:00:00.000Z';
const EMAIL = 'opaque_staff@example.invalid';
const ENV = { CALENDAR_PILOT_MANAGER_EMAILS: EMAIL };
const role = roleForCalendarPilotEmail(EMAIL, ENV);
if (role === undefined) throw new Error('opaque_fixture_role_missing');

function fixture(patch: Record<string, unknown> = {}) {
  const decoded = {
    uid: 'opaque_staff',
    email: EMAIL,
    email_verified: true,
    auth_time: Date.parse(NOW) / 1000,
    firebase: { sign_in_provider: 'google.com', sign_in_second_factor: 'totp' },
    ...patch
  };
  const auth = {
    verifyIdToken: vi.fn().mockResolvedValue(decoded),
    verifySessionCookie: vi.fn().mockResolvedValue(decoded),
    getUser: vi.fn().mockResolvedValue({
      disabled: false,
      uid: decoded.uid,
      email: decoded.email,
      emailVerified: true
    }),
    createSessionCookie: vi.fn().mockResolvedValue('opaque_cookie')
  };
  const rows = new Map<string, Record<string, unknown>>();
  const update = vi.fn(
    (ref: { id: string }, patch: Record<string, unknown>) => {
      rows.set(ref.id, { ...rows.get(ref.id), ...patch });
    }
  );
  const db = {
    collection: () => ({
      doc: (id: string) => ({
        id,
        get: () =>
          Promise.resolve({
            exists: rows.has(id),
            data: () => rows.get(id)
          }),
        create: vi.fn(async (record: Record<string, unknown>) => {
          rows.set(id, record);
          return Promise.resolve();
        })
      })
    }),
    runTransaction: async (work: (transaction: unknown) => Promise<void>) =>
      work({
        get: async (ref: { id: string }) =>
          Promise.resolve({
            exists: rows.has(ref.id),
            data: () => rows.get(ref.id)
          }),
        update
      })
  };
  const service = new CalendarPilotSessionService(
    auth as never,
    db as never,
    ENV
  );
  return { auth, rows, service, update, decoded };
}

describe('SOL29 session proof and allowlist regressions', () => {
  it('does not issue verified patient identity from an unbound Firebase UID', async () => {
    const b = fixture({ email: 'opaque_nonstaff@example.invalid' });
    const authenticator = new InternalTestBookingAuthenticator(
      {} as never,
      b.auth as never
    );
    await expect(
      authenticator.authenticate({
        method: 'GET',
        headers: { authorization: 'Bearer opaque_token' }
      })
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
  });

  it('rejects any normalized allowlist overlap without role fallback', () => {
    const environment = {
      CALENDAR_PILOT_MANAGER_EMAILS: `${EMAIL},opaque_other@example.invalid`,
      CALENDAR_PILOT_FRONT_DESK_EMAILS: ` ${EMAIL.toUpperCase()} `
    };
    expect(() => roleForCalendarPilotEmail(EMAIL, environment)).toThrow(
      AuthenticationRequiredError
    );
    expect(() =>
      roleForCalendarPilotEmail('opaque_other@example.invalid', environment)
    ).toThrow(AuthenticationRequiredError);
    expect(() => roleForCalendarPilotEmail(undefined, environment)).toThrow(
      AuthenticationRequiredError
    );
  });

  it.each([
    undefined,
    NaN,
    -1,
    Date.parse(NOW) / 1000 + 1,
    Date.parse(NOW) / 1000 - STAFF_ABSOLUTE_SESSION_MS / 1000
  ])(
    'denies invalid or expired trusted auth_time %s before issuance',
    async (auth_time) => {
      const b = fixture({ auth_time });
      await expect(
        b.service.create('opaque_token', NOW)
      ).rejects.toBeInstanceOf(AuthenticationRequiredError);
      expect(b.auth.createSessionCookie).not.toHaveBeenCalled();
      expect(b.rows.size).toBe(0);
    }
  );

  it('does not extend the absolute lifetime on exchange of the same proof', async () => {
    const b = fixture();
    const later = new Date(Date.parse(NOW) + 60_000).toISOString();
    const issued = await b.service.create('opaque_token', later);
    expect(issued.cookieMaxAgeSeconds).toBe(
      (STAFF_ABSOLUTE_SESSION_MS - 60_000) / 1000
    );
    expect([...b.rows.values()][0]?.expiresAt).toBe(
      new Date(Date.parse(NOW) + STAFF_ABSOLUTE_SESSION_MS).toISOString()
    );
    expect(b.auth.createSessionCookie).toHaveBeenCalledWith('opaque_token', {
      expiresIn: STAFF_ABSOLUTE_SESSION_MS - 60_000
    });
  });

  it('keeps the original seven-day deadline when a session is restored', async () => {
    const b = fixture();
    const later = new Date(
      Date.parse(NOW) + 2 * 24 * 60 * 60 * 1000
    ).toISOString();
    const issued = await b.service.create('opaque_token', later);
    expect(issued.cookieMaxAgeSeconds).toBe(5 * 24 * 60 * 60);
    expect([...b.rows.values()][0]?.expiresAt).toBe(
      new Date(Date.parse(NOW) + 7 * 24 * 60 * 60 * 1000).toISOString()
    );
  });

  it('starts a new seven-day lifetime from the token authentication time', async () => {
    const later = new Date(
      Date.parse(NOW) + 2 * 24 * 60 * 60 * 1000
    ).toISOString();
    const b = fixture({ auth_time: Date.parse(later) / 1000 });
    const issued = await b.service.create('opaque_token', later);
    expect(issued.cookieMaxAgeSeconds).toBe(7 * 24 * 60 * 60);
    expect([...b.rows.values()][0]?.expiresAt).toBe(
      new Date(Date.parse(later) + 7 * 24 * 60 * 60 * 1000).toISOString()
    );
  });

  it('rejects exchange at the seven-day boundary', async () => {
    const b = fixture();
    await expect(
      b.service.create(
        'opaque_token',
        new Date(Date.parse(NOW) + 7 * 24 * 60 * 60 * 1000).toISOString()
      )
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    expect(b.auth.createSessionCookie).not.toHaveBeenCalled();
  });

  it('refuses a remainder below the installed SDK five-minute minimum', async () => {
    const b = fixture();
    await expect(
      b.service.create(
        'opaque_token',
        new Date(
          Date.parse(NOW) + STAFF_ABSOLUTE_SESSION_MS - 299_000
        ).toISOString()
      )
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    expect(b.auth.createSessionCookie).not.toHaveBeenCalled();
  });

  it.each(['password', 'anonymous', undefined])(
    'rejects a non-Google provider %s despite TOTP',
    async (sign_in_provider) => {
      const b = fixture({
        firebase: { sign_in_provider, sign_in_second_factor: 'totp' }
      });
      await expect(
        b.service.create('opaque_token', NOW)
      ).rejects.toBeInstanceOf(AuthenticationRequiredError);
      expect(b.auth.createSessionCookie).not.toHaveBeenCalled();
    }
  );

  it.each([undefined, null, [], 'malformed-claims'])(
    'denies malformed Firebase claims (%j) before cookie issuance',
    async (firebase) => {
      const b = fixture({ firebase });
      await expect(
        b.service.create('opaque_token', NOW)
      ).rejects.toBeInstanceOf(AuthenticationRequiredError);
      expect(b.auth.createSessionCookie).not.toHaveBeenCalled();
      expect(b.rows.size).toBe(0);
    }
  );

  it.each([
    { sign_in_provider: 'password', sign_in_second_factor: 'totp' },
    { sign_in_provider: 'custom', sign_in_second_factor: 'totp' },
    { sign_in_provider: 'GOOGLE.COM', sign_in_second_factor: 'totp' },
    { sign_in_provider: 123, sign_in_second_factor: 'totp' },
    { sign_in_second_factor: 'totp' },
    undefined,
    null,
    [],
    'malformed-claims'
  ])(
    'rejects a cookie proof without exact Google + TOTP claims (%j), even with an active stored session',
    async (firebase) => {
      const b = fixture();
      const issued = await b.service.create('opaque_token', NOW);
      const originalRows = [...b.rows.entries()];
      b.auth.getUser.mockClear();
      b.auth.createSessionCookie.mockClear();
      b.auth.verifySessionCookie.mockResolvedValue({ ...b.decoded, firebase });
      await expect(
        b.service.authenticate(
          issued.cookieValue,
          new Date(Date.parse(NOW) + 60_000).toISOString()
        )
      ).rejects.toMatchObject({
        name: 'AuthenticationRequiredError',
        message: 'Authentication is required.'
      });
      expect(b.auth.getUser).not.toHaveBeenCalled();
      expect(b.auth.createSessionCookie).not.toHaveBeenCalled();
      expect(b.update).not.toHaveBeenCalled();
      expect([...b.rows.entries()]).toEqual(originalRows);
    }
  );

  it.each([
    'auth/user-disabled',
    'auth/id-token-revoked',
    'auth/argument-error'
  ])('classifies SDK denial %s without issuance', async (code) => {
    const b = fixture();
    b.auth.verifyIdToken.mockRejectedValue({
      code,
      message: 'opaque_private_message'
    });
    await expect(b.service.create('opaque_token', NOW)).rejects.toBeInstanceOf(
      AuthenticationRequiredError
    );
    expect(b.auth.createSessionCookie).not.toHaveBeenCalled();
    expect(b.rows.size).toBe(0);
  });

  it.each([
    'auth/user-disabled',
    'auth/session-cookie-revoked',
    'auth/argument-error'
  ])('denies cookie SDK proof %s before account lookup', async (code) => {
    const b = fixture();
    b.auth.verifySessionCookie.mockRejectedValue({
      code,
      message: 'opaque_private_message'
    });
    const denial = await b.service
      .authenticate('opaque_cookie', NOW)
      .catch((error: unknown) => error);

    expect(denial).toBeInstanceOf(AuthenticationRequiredError);
    expect(denial).toHaveProperty('message', 'Authentication is required.');
    expect(b.auth.verifySessionCookie).toHaveBeenCalledWith(
      'opaque_cookie',
      true
    );
    expect(b.auth.getUser).not.toHaveBeenCalled();
    expect(b.auth.createSessionCookie).not.toHaveBeenCalled();
    expect(b.update).not.toHaveBeenCalled();
    expect(b.rows.size).toBe(0);
  });

  it.each(['create', 'authenticate'] as const)(
    'denies a newly disabled account after %s proof verification',
    async (operation) => {
      const b = fixture();
      b.auth.getUser.mockResolvedValue({
        disabled: true,
        uid: 'opaque_staff',
        email: EMAIL,
        emailVerified: true
      });
      const denial = await b.service[operation]('opaque_token', NOW).catch(
        (error: unknown) => error
      );

      expect(denial).toBeInstanceOf(AuthenticationRequiredError);
      expect(denial).toHaveProperty('message', 'Authentication is required.');
      expect(b.auth.getUser).toHaveBeenCalledWith('opaque_staff');
      expect(b.auth.createSessionCookie).not.toHaveBeenCalled();
      expect(b.update).not.toHaveBeenCalled();
      expect(b.rows.size).toBe(0);
    }
  );

  it('does not persist when disabled during issuance', async () => {
    const b = fixture();
    b.auth.getUser
      .mockResolvedValueOnce({
        disabled: false,
        uid: 'opaque_staff',
        email: EMAIL,
        emailVerified: true
      })
      .mockResolvedValueOnce({
        disabled: true,
        uid: 'opaque_staff',
        email: EMAIL,
        emailVerified: true
      });
    const denial = await b.service
      .create('opaque_token', NOW)
      .catch((error: unknown) => error);

    expect(denial).toBeInstanceOf(AuthenticationRequiredError);
    expect(denial).toHaveProperty('message', 'Authentication is required.');
    expect(b.auth.getUser).toHaveBeenCalledTimes(2);
    expect(b.auth.createSessionCookie).toHaveBeenCalledOnce();
    expect(b.update).not.toHaveBeenCalled();
    expect(b.rows.size).toBe(0);
  });

  it('does not issue or persist a session when the verified account quota rejects', async () => {
    const b = fixture();
    const sessions = {
      create: (
        token: string,
        _now: unknown,
        beforeIssue: (uid: string) => Promise<void>
      ) => b.service.create(token, NOW, beforeIssue)
    };
    const limits = {
      authenticateAttempt: (_input: unknown, verify: () => Promise<unknown>) =>
        verify(),
      assertUnauthenticatedIp: vi.fn(async () => {}),
      assertIdentifiedWrite: vi.fn(async (_uid: string) => {})
    };
    const controller = new CalendarPilotSessionController(
      sessions as never,
      limits as never
    );
    const request = {
      ip: '192.0.2.1',
      headers: { 'content-type': 'application/json' }
    };
    const body = { idToken: 'synthetic-proof-'.repeat(8) };
    const reply = { header: vi.fn() };

    await controller.create(body, reply, request);
    expect(limits.assertIdentifiedWrite).toHaveBeenCalledWith('opaque_staff');
    expect(reply.header).toHaveBeenCalledOnce();
    expect(b.auth.createSessionCookie).toHaveBeenCalledOnce();
    expect(b.rows.size).toBe(1);
    const previousRows = [...b.rows.entries()];

    reply.header.mockClear();
    b.auth.createSessionCookie.mockClear();
    limits.assertIdentifiedWrite.mockClear();
    limits.assertIdentifiedWrite.mockRejectedValueOnce(
      new RateLimitedError(60)
    );
    await expect(
      controller.create(body, reply, request)
    ).rejects.toBeInstanceOf(RateLimitedError);
    expect(limits.assertIdentifiedWrite).toHaveBeenCalledOnce();
    expect(limits.assertIdentifiedWrite).toHaveBeenCalledWith('opaque_staff');
    expect(reply.header).not.toHaveBeenCalled();
    expect(b.auth.createSessionCookie).not.toHaveBeenCalled();
    expect([...b.rows.entries()]).toEqual(previousRows);
  });

  it('keeps the valid current Google/TOTP account path without redundant same-minute writes or an idle timeout', async () => {
    const b = fixture();
    const issued = await b.service.create('opaque_token', NOW);
    await expect(
      b.service.authenticate(
        issued.cookieValue,
        new Date(Date.parse(NOW) + 30_000).toISOString()
      )
    ).resolves.toMatchObject({ actorId: 'opaque_staff', actorRole: role });
    expect(b.update).not.toHaveBeenCalled();
    await expect(
      b.service.authenticate(
        issued.cookieValue,
        new Date(Date.parse(NOW) + 59_999).toISOString()
      )
    ).resolves.toMatchObject({ actorId: 'opaque_staff', actorRole: role });
    expect(b.update).not.toHaveBeenCalled();
    await b.service.authenticate(
      issued.cookieValue,
      new Date(Date.parse(NOW) + 60_000).toISOString()
    );
    expect(b.update).toHaveBeenCalledOnce();
    expect(b.update).toHaveBeenCalledWith(expect.anything(), {
      lastSeenAt: new Date(Date.parse(NOW) + 60_000).toISOString()
    });
    await b.service.authenticate(
      issued.cookieValue,
      new Date(Date.parse(NOW) + 60_500).toISOString()
    );
    expect(b.update).toHaveBeenCalledOnce();
    expect(b.auth.verifyIdToken).toHaveBeenCalledWith('opaque_token', true);
    expect(b.auth.verifySessionCookie).toHaveBeenCalledWith(
      'opaque_cookie',
      true
    );
  });
});

describe('E4-15 existing CAL-PILOT session read boundaries', () => {
  it.each([
    { data: undefined },
    { data: null },
    { data: [] },
    { data: 'opaque_malformed_record' }
  ])(
    'maps malformed stored document %j to authentication denial',
    async ({ data }) => {
      const b = fixture();
      const issued = await b.service.create('opaque_token', NOW);
      const id = [...b.rows.keys()][0]!;
      b.rows.set(id, data as never);
      await expect(
        b.service.authenticate(issued.cookieValue, NOW)
      ).rejects.toBeInstanceOf(AuthenticationRequiredError);
      await expect(
        b.service.assertCsrf(id, issued.csrfToken)
      ).rejects.toBeInstanceOf(AuthenticationRequiredError);
      expect(b.update).not.toHaveBeenCalled();
    }
  );

  it.each([
    { actorId: null },
    { actorRole: null },
    { createdAt: null },
    { lastSeenAt: 42 },
    { expiresAt: [] },
    { revokedAt: {} },
    { csrfHash: undefined },
    { csrfHash: null },
    { csrfHash: 42 },
    { csrfHash: 'opaque_not_hex' },
    { csrfHash: 'a'.repeat(63) }
  ])(
    'rejects corrupt authentication metadata %j without a write',
    async (patch) => {
      const b = fixture();
      const issued = await b.service.create('opaque_token', NOW);
      const id = [...b.rows.keys()][0]!;
      b.rows.set(id, { ...b.rows.get(id), ...patch });
      await expect(
        b.service.authenticate(issued.cookieValue, NOW)
      ).rejects.toBeInstanceOf(AuthenticationRequiredError);
      expect(b.update).not.toHaveBeenCalled();
    }
  );

  it.each([undefined, null, {}, 42, 'opaque_not_hex', 'a'.repeat(63)])(
    'maps malformed stored CSRF hash %j to authentication denial',
    async (csrfHash) => {
      const b = fixture();
      const issued = await b.service.create('opaque_token', NOW);
      const id = [...b.rows.keys()][0]!;
      b.rows.set(id, { ...b.rows.get(id), csrfHash });
      await expect(
        b.service.assertCsrf(id, issued.csrfToken)
      ).rejects.toBeInstanceOf(AuthenticationRequiredError);
      expect(b.update).not.toHaveBeenCalled();
    }
  );

  it('rejects a valid hash with non-hex suffix instead of accepting Buffer truncation', async () => {
    const b = fixture();
    const issued = await b.service.create('opaque_token', NOW);
    const id = [...b.rows.keys()][0]!;
    const record = b.rows.get(id)!;
    b.rows.set(id, {
      ...record,
      csrfHash: `${String(record.csrfHash)}not_hex`
    });
    await expect(
      b.service.assertCsrf(id, issued.csrfToken)
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    await expect(
      b.service.authenticate(issued.cookieValue, NOW)
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    expect(b.update).not.toHaveBeenCalled();
  });

  it('preserves the issued legacy record and case-insensitive valid hex CSRF matching', async () => {
    const b = fixture();
    const issued = await b.service.create('opaque_token', NOW);
    const id = [...b.rows.keys()][0]!;
    const record = b.rows.get(id)!;
    expect(record).not.toHaveProperty('schemaVersion');
    b.rows.set(id, {
      ...record,
      csrfHash: String(record.csrfHash).toUpperCase()
    });
    await expect(
      b.service.authenticate(issued.cookieValue, NOW)
    ).resolves.toMatchObject({ actorId: 'opaque_staff', actorRole: role });
    await expect(
      b.service.assertCsrf(id, issued.csrfToken)
    ).resolves.toBeUndefined();
    await expect(
      b.service.assertCsrf(id, 'opaque_wrong_csrf')
    ).rejects.toBeInstanceOf(AuthenticationRequiredError);
    expect(b.update).not.toHaveBeenCalled();
  });
});
