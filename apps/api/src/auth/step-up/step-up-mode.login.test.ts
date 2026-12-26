import type { Auth } from 'firebase-admin/auth';
import type { ExecutionContext } from '@nestjs/common';
import { describe, expect, it } from 'vitest';

import { InternalTestBookingAuthenticator } from '../../internal-test-booking/internal-test-booking.authenticator.js';
import { AuthenticationRequiredError } from '../../platform/errors/api-error.js';
import {
  CalendarPilotSessionGuard,
  StepUpSessionGuard
} from '../calendar-pilot.guard.js';
import {
  CalendarPilotSessionService,
  type CalendarPilotSessionService as Sessions
} from '../calendar-pilot-session.js';
import { MemoryFirestore } from '../../../../../tests/helpers/memory-firestore.js';

const NOW = '2031-03-01T00:00:00.000Z';
const EMAIL = 'login.alpha@example.com';
const ID_TOKEN = 'id_token_fixture';
const COOKIE = 'session_cookie_fixture';

const decoded = (secondFactor: boolean) => ({
  uid: 'actor_alpha',
  email: EMAIL,
  email_verified: true,
  auth_time: Date.parse(NOW) / 1000,
  firebase: {
    sign_in_provider: 'google.com',
    ...(secondFactor ? { sign_in_second_factor: 'totp' } : {})
  }
});

function setup(mode: string | undefined, secondFactor: boolean) {
  const db = new MemoryFirestore();
  const auth = {
    verifyIdToken: () => Promise.resolve(decoded(secondFactor)),
    verifySessionCookie: () => Promise.resolve(decoded(secondFactor)),
    getUser: () => Promise.resolve({ disabled: false }),
    createSessionCookie: () => Promise.resolve(COOKIE)
  };
  const environment = {
    CALENDAR_PILOT_MANAGER_EMAILS: EMAIL,
    CALENDAR_PILOT_FRONT_DESK_EMAILS: '',
    ...(mode === undefined ? {} : { STAFF_STEP_UP_MODE: mode })
  } as NodeJS.ProcessEnv;
  const create = {
    ...db,
    collection: (name: string) => ({
      doc: (id: string) => ({
        ...db.collection(name).doc(id),
        create: (record: Record<string, unknown>) => {
          db.seed(`${name}/${id}`, record);
          return Promise.resolve();
        }
      })
    }),
    runTransaction: db.runTransaction.bind(db)
  };
  const service = new CalendarPilotSessionService(
    auth as never,
    create as never,
    environment
  );
  return { db, service };
}

describe('login in each mode', () => {
  it('server mode: a Google login without the Firebase second factor makes a session and passes later requests', async () => {
    const { service } = setup('server', false);
    const created = await service.create(ID_TOKEN, NOW);
    expect(created.cookieValue).toBe(COOKIE);
    await expect(service.authenticate(COOKIE, NOW)).resolves.toMatchObject({
      actorId: 'actor_alpha',
      actorRole: 'manager'
    });
  });

  it.each([undefined, 'firebase'])(
    'firebase mode (%s): the same login is refused, as before',
    async (mode) => {
      const { service } = setup(mode, false);
      await expect(service.create(ID_TOKEN, NOW)).rejects.toBeInstanceOf(
        AuthenticationRequiredError
      );
      await expect(service.authenticate(COOKIE, NOW)).rejects.toBeInstanceOf(
        AuthenticationRequiredError
      );
    }
  );

  it('firebase mode still accepts a login with the second factor', async () => {
    const { service } = setup(undefined, true);
    await expect(service.create(ID_TOKEN, NOW)).resolves.toMatchObject({
      cookieValue: COOKIE
    });
  });

  it('refuses to start in an unknown mode', () => {
    expect(() => setup('both', true)).toThrow(/STAFF_STEP_UP_MODE/);
  });
});

describe('both login checks carry the session id', () => {
  const sessions = (stepUpMode: 'firebase' | 'server') =>
    ({
      stepUpMode,
      authenticate: () =>
        Promise.resolve({
          actorId: 'actor_alpha',
          actorRole: 'manager',
          sessionId: 'session_alpha'
        }),
      assertCsrf: () => Promise.resolve()
    }) as unknown as Sessions;
  const limiter = {
    authenticateAttempt: (_id: unknown, verify: () => Promise<unknown>) =>
      verify(),
    assertRequest: () => Promise.resolve()
  };
  const request = () => ({
    method: 'POST',
    headers: { cookie: `__session=${COOKIE}`, 'x-csrf-token': 'csrf_fixture' }
  });
  const run = async (guard: CalendarPilotSessionGuard) => {
    const req = request() as Record<string, unknown>;
    await guard.canActivate({
      switchToHttp: () => ({ getRequest: () => req })
    } as unknown as ExecutionContext);
    return req['calendarPilotAuthentication'];
  };

  it('the session guard adds sessionId only in server mode', async () => {
    expect(
      await run(
        new CalendarPilotSessionGuard(sessions('server'), limiter as never)
      )
    ).toEqual({
      actorId: 'actor_alpha',
      actorRole: 'manager',
      sessionId: 'session_alpha'
    });
    expect(
      await run(
        new CalendarPilotSessionGuard(sessions('firebase'), limiter as never)
      )
    ).toEqual({
      actorId: 'actor_alpha',
      actorRole: 'manager'
    });
  });

  it('the step-up routes get it in every mode', async () => {
    expect(
      await run(new StepUpSessionGuard(sessions('firebase'), limiter as never))
    ).toMatchObject({
      sessionId: 'session_alpha'
    });
  });

  it('the booking authenticator adds sessionId only in server mode', async () => {
    const authenticate = async (mode: 'firebase' | 'server') =>
      new InternalTestBookingAuthenticator(
        sessions(mode),
        {} as Auth
      ).authenticate({
        method: 'POST',
        headers: {
          cookie: `__session=${COOKIE}`,
          'x-csrf-token': 'csrf_fixture'
        }
      });
    await expect(authenticate('server')).resolves.toMatchObject({
      sessionId: 'session_alpha'
    });
    expect(await authenticate('firebase')).not.toHaveProperty('sessionId');
  });
});
