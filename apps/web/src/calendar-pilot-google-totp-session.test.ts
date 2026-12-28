import {
  calendarPilotAuthenticationGeneration,
  calendarPilotVerifiedActor,
  invalidateCalendarPilotAuthority,
  subscribeCalendarPilotClientAuthority
} from '../public/modules/calendar-pilot-authority.js';
import {
  CALENDAR_PILOT_LOGOUT_INCOMPLETE_TEXT,
  verifyCalendarPilotClientSession
} from '../public/modules/pilot-google-totp-session.js';
import { OPERATIONAL_ROLES } from '@beauessence/domain';
import { describe, expect, it, vi } from 'vitest';

import {
  CALENDAR_PILOT_AUTH_OUTCOME,
  CALENDAR_PILOT_LOGOUT_GUARD_KEY,
  SESSION_EXPIRED_MESSAGE,
  SIGN_IN_REFUSED_MESSAGE,
  STALE_FIRST_FACTOR_REAUTH_MESSAGE,
  TOTP_ENROLLMENT_REAUTH_MESSAGE,
  abandonFirebaseClientSession,
  clearCalendarPilotClientAuthState,
  completeGoogleSignIn,
  isCalendarPilotLogoutInProgress,
  isCalendarPilotSessionAuthenticationRequired,
  registerCalendarPilotReauthenticationBridge,
  shouldHydrateCalendarPilotWorkbench,
  teardownCalendarPilotSessions,
  deleteCalendarPilotServerSession,
  runWorkbenchCalendarPilotLogout
} from '../public/modules/pilot-google-totp-session.js';
import { REAUTH_TOTP_MESSAGES } from './reauth-totp-dialog.js';

function memoryStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    getItem(name: string) {
      return store.has(name) ? store.get(name)! : null;
    },
    setItem(name: string, value: string) {
      store.set(name, value);
    },
    removeItem(name: string) {
      store.delete(name);
    }
  };
}

function authenticationRequired() {
  const error = new Error('請先登入後再操作。');
  (error as Error & { code: string }).code = 'AUTHENTICATION_REQUIRED';
  return error;
}

function portsWith(
  overrides: Record<string, unknown> = {},
  storage = memoryStorage()
) {
  const enrolledUser = {
    syntheticId: 'staff_synthetic_001',
    enrolledFactors: [{ factorId: 'totp' }]
  };
  const enroll = vi.fn(() => Promise.resolve());
  const getIdToken = vi.fn(() =>
    Promise.resolve('id-token-synthetic'.padEnd(120, 'x'))
  );
  const createCalendarSession = vi.fn(() =>
    Promise.resolve({
      csrfToken: 'csrf_test',
      role: 'manager'
    })
  );
  const signOut = vi.fn(() => Promise.resolve());
  const promptTotp = vi.fn(() => Promise.resolve('123456'));
  const resolveSignIn = vi.fn(() => Promise.resolve({ user: enrolledUser }));
  const getRedirectResult = vi.fn(() => Promise.resolve(null));
  return {
    storage,
    enroll,
    getIdToken,
    createCalendarSession,
    signOut,
    promptTotp,
    resolveSignIn,
    getRedirectResult,
    ports: {
      getRedirectResult,
      getMultiFactorResolver: vi.fn(() => ({
        hints: [{ factorId: 'totp', uid: 'factor_synthetic_001' }],
        resolveSignIn
      })),
      totp: {
        FACTOR_ID: 'totp',
        generateSecret: vi.fn(() =>
          Promise.resolve({
            secretKey: 'ENROLLMENT_SECRET_TEST_ONLY'
          })
        ),
        assertionForEnrollment: vi.fn((secret, code) => ({
          kind: 'enroll',
          secret,
          code
        })),
        assertionForSignIn: vi.fn((factorUid, code) => ({
          kind: 'signIn',
          factorUid,
          code
        }))
      },
      multiFactor: vi.fn((user: { enrolledFactors?: unknown[] }) => ({
        enrolledFactors: user.enrolledFactors ?? [],
        getSession: vi.fn(() =>
          Promise.resolve({ session: 'enrollment_session' })
        ),
        enroll
      })),
      signOut,
      resolveBootUser: vi.fn(
        ({ redirectResult }: { redirectResult?: { user?: unknown } }) =>
          Promise.resolve(redirectResult?.user ?? null)
      ),
      promptTotp,
      getIdToken,
      createCalendarSession,
      storage,
      ...overrides
    }
  };
}

it('the shared incomplete-logout notice tells staff to have a manager disable the account', () => {
  expect(CALENDAR_PILOT_LOGOUT_INCOMPLETE_TEXT).toContain(
    '請通知主管，主管會請維護者停用帳號。'
  );
});

describe('clearCalendarPilotClientAuthState', () => {
  it('removes only CAL-PILOT bootstrap keys', () => {
    const storage = memoryStorage({
      calPilotCsrf: 'csrf_stale',
      calPilotRole: 'manager',
      // 日曆審核的步驟單走到第幾步：下一個登入的人看不到。
      calPilotSteps: '{"cand_opaque_001":3}',
      unrelated: 'keep'
    });
    clearCalendarPilotClientAuthState(storage);
    expect(storage.getItem('calPilotSteps')).toBeNull();
    expect(storage.getItem('calPilotCsrf')).toBeNull();
    expect(storage.getItem('calPilotRole')).toBeNull();
    expect(storage.getItem('unrelated')).toBe('keep');
  });
});

describe('isCalendarPilotSessionAuthenticationRequired', () => {
  it('matches only the session-exchange API code', () => {
    expect(
      isCalendarPilotSessionAuthenticationRequired(authenticationRequired())
    ).toBe(true);
    expect(
      isCalendarPilotSessionAuthenticationRequired({
        code: 'auth/invalid-verification-code'
      })
    ).toBe(false);
    expect(isCalendarPilotSessionAuthenticationRequired(null)).toBe(false);
  });
});

describe('completeGoogleSignIn', () => {
  it('enrolls a new TOTP factor then signs out without exchanging a session', async () => {
    const newUser = { syntheticId: 'staff_synthetic_new', enrolledFactors: [] };
    const { ports, enroll, getIdToken, createCalendarSession, signOut } =
      portsWith({
        getRedirectResult: vi.fn(() => Promise.resolve({ user: newUser })),
        resolveBootUser: vi.fn(() => Promise.resolve(newUser))
      });

    const result = await completeGoogleSignIn(ports);

    expect(result).toEqual({
      outcome: CALENDAR_PILOT_AUTH_OUTCOME.NEEDS_REAUTHENTICATION,
      message: TOTP_ENROLLMENT_REAUTH_MESSAGE
    });
    expect(enroll).toHaveBeenCalledTimes(1);
    expect(ports.promptTotp).toHaveBeenCalledWith({
      enrollmentKey: 'ENROLLMENT_SECRET_TEST_ONLY'
    });
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(getIdToken).not.toHaveBeenCalled();
    expect(createCalendarSession).not.toHaveBeenCalled();
    expect(ports.storage.getItem('calPilotCsrf')).toBeNull();
  });

  it('exchanges a server session after TOTP resolveSignIn', async () => {
    const mfaError = Object.assign(new Error('mfa'), {
      code: 'auth/multi-factor-auth-required'
    });
    const { ports, getIdToken, createCalendarSession, resolveSignIn, signOut } =
      portsWith({
        getRedirectResult: vi.fn(() => Promise.reject(mfaError)),
        resolveBootUser: vi.fn(
          ({ redirectResult }: { redirectResult?: { user?: unknown } }) =>
            Promise.resolve(redirectResult?.user ?? null)
        )
      });

    const result = await completeGoogleSignIn(ports);

    expect(resolveSignIn).toHaveBeenCalledTimes(1);
    expect(getIdToken).toHaveBeenCalledTimes(1);
    expect(getIdToken).toHaveBeenCalledWith(
      expect.objectContaining({ syntheticId: 'staff_synthetic_001' }),
      true
    );
    expect(createCalendarSession).toHaveBeenCalledTimes(1);
    expect(signOut).not.toHaveBeenCalled();
    expect(result).toEqual({
      outcome: CALENDAR_PILOT_AUTH_OUTCOME.AUTHENTICATED,
      csrfToken: 'csrf_test',
      role: 'manager'
    });
    expect(ports.storage.getItem('calPilotCsrf')).toBe('csrf_test');
    expect(ports.storage.getItem('calPilotRole')).toBe('manager');
  });

  it.each(['front_desk', 'system_admin'])(
    'stores the %s role the server returned',
    async (role) => {
      const user = {
        syntheticId: 'staff_synthetic_001',
        enrolledFactors: [{ factorId: 'totp' }]
      };
      const { ports } = portsWith({
        resolveBootUser: vi.fn(() => Promise.resolve(user)),
        createCalendarSession: vi.fn(() =>
          Promise.resolve({ csrfToken: 'csrf_test', role })
        )
      });

      const result = await completeGoogleSignIn(ports);

      expect(result).toMatchObject({ csrfToken: 'csrf_test', role });
      expect(ports.storage.getItem('calPilotRole')).toBe(role);
    }
  );

  it('does not store a role the workbench does not know', async () => {
    const user = {
      syntheticId: 'staff_synthetic_001',
      enrolledFactors: [{ factorId: 'totp' }]
    };
    const { ports } = portsWith({
      resolveBootUser: vi.fn(() => Promise.resolve(user)),
      createCalendarSession: vi.fn(() =>
        Promise.resolve({ csrfToken: 'csrf_test', role: 'auditor' })
      )
    });
    await completeGoogleSignIn(ports);
    expect(ports.storage.getItem('calPilotRole')).toBeNull();
  });

  it('signs out a stale first-factor user after session-exchange 401', async () => {
    const staleUser = {
      syntheticId: 'staff_synthetic_stale',
      enrolledFactors: [{ factorId: 'totp' }]
    };
    const storage = memoryStorage({
      calPilotCsrf: 'csrf_stale',
      calPilotRole: 'manager',
      unrelated: 'keep'
    });
    const { ports } = portsWith(
      {
        resolveBootUser: vi.fn(() => Promise.resolve(staleUser)),
        createCalendarSession: vi.fn(() =>
          Promise.reject(authenticationRequired())
        )
      },
      storage
    );

    const result = await completeGoogleSignIn(ports);

    expect(ports.getIdToken).toHaveBeenCalledTimes(1);
    expect(ports.createCalendarSession).toHaveBeenCalledTimes(1);
    expect(ports.signOut).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      outcome: CALENDAR_PILOT_AUTH_OUTCOME.NEEDS_REAUTHENTICATION,
      message: STALE_FIRST_FACTOR_REAUTH_MESSAGE
    });
    expect(storage.getItem('calPilotCsrf')).toBeNull();
    expect(storage.getItem('calPilotRole')).toBeNull();
    expect(storage.getItem('unrelated')).toBe('keep');
  });

  it('does not report a missing code step after the code was accepted', async () => {
    const { ports } = portsWith({
      getRedirectResult: vi.fn(() =>
        Promise.reject(
          Object.assign(new Error('mfa'), {
            code: 'auth/multi-factor-auth-required'
          })
        )
      ),
      createCalendarSession: vi.fn(() =>
        Promise.reject(authenticationRequired())
      )
    });

    const result = await completeGoogleSignIn(ports);

    expect(result).toMatchObject({
      outcome: CALENDAR_PILOT_AUTH_OUTCOME.NEEDS_REAUTHENTICATION,
      message:
        '還是無法登入，這個 Google 帳號可能沒有工作臺的使用權限。請改用其他帳號登入，或請主管確認。'
    });
    expect(ports.signOut).toHaveBeenCalledOnce();
  });

  // STAFF-STEP-UP-2026-12-17：新模式登入只選 Google 帳號。
  describe('with loginSecondFactor', () => {
    const noFactor = { syntheticId: 'staff_synthetic_002' };

    it('none, no old factor: goes straight to a session and enrolls nobody', async () => {
      const bench = portsWith({
        loginSecondFactor: 'none',
        getRedirectResult: vi.fn(() => Promise.resolve({ user: noFactor }))
      });

      const result = await completeGoogleSignIn(bench.ports);

      expect(result.outcome).toBe(CALENDAR_PILOT_AUTH_OUTCOME.AUTHENTICATED);
      expect(bench.enroll).not.toHaveBeenCalled();
      expect(bench.promptTotp).not.toHaveBeenCalled();
      expect(bench.signOut).not.toHaveBeenCalled();
      expect(bench.createCalendarSession).toHaveBeenCalledTimes(1);
    });

    it.each(['firebase', undefined])(
      '%s, no old factor: still enrolls first',
      async (loginSecondFactor) => {
        const bench = portsWith({
          loginSecondFactor,
          getRedirectResult: vi.fn(() => Promise.resolve({ user: noFactor }))
        });

        const result = await completeGoogleSignIn(bench.ports);

        expect(result).toEqual({
          outcome: CALENDAR_PILOT_AUTH_OUTCOME.NEEDS_REAUTHENTICATION,
          message: TOTP_ENROLLMENT_REAUTH_MESSAGE
        });
        expect(bench.enroll).toHaveBeenCalledTimes(1);
        expect(bench.createCalendarSession).not.toHaveBeenCalled();
      }
    );

    it('none, old factor still on the account: asks for that code, then signs in', async () => {
      const mfaRequired = Object.assign(new Error('mfa'), {
        code: 'auth/multi-factor-auth-required'
      });
      const bench = portsWith({
        loginSecondFactor: 'none',
        getRedirectResult: vi.fn(() => Promise.reject(mfaRequired))
      });

      const result = await completeGoogleSignIn(bench.ports);

      expect(result.outcome).toBe(CALENDAR_PILOT_AUTH_OUTCOME.AUTHENTICATED);
      expect(bench.promptTotp).toHaveBeenCalledTimes(1);
      expect(bench.enroll).not.toHaveBeenCalled();
      expect(bench.createCalendarSession).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['just picked the account', { user: noFactor }, SIGN_IN_REFUSED_MESSAGE],
      ['a sign-in the browser kept', null, SESSION_EXPIRED_MESSAGE]
    ])(
      'none, refused (%s): never says a code is still missing',
      async (_label, redirectResult, message) => {
        const bench = portsWith({
          loginSecondFactor: 'none',
          getRedirectResult: vi.fn(() => Promise.resolve(redirectResult)),
          resolveBootUser: vi.fn(() => Promise.resolve(noFactor)),
          createCalendarSession: vi.fn(() =>
            Promise.reject(authenticationRequired())
          )
        });

        const result = await completeGoogleSignIn(bench.ports);

        expect(result).toEqual({
          outcome: CALENDAR_PILOT_AUTH_OUTCOME.NEEDS_REAUTHENTICATION,
          message
        });
        expect(message).not.toBe(STALE_FIRST_FACTOR_REAUTH_MESSAGE);
        expect(message).not.toContain('驗證碼這一步');
        expect(bench.signOut).toHaveBeenCalledTimes(1);
      }
    );
  });

  it('marks a failed first-time setup', async () => {
    const user = { enrolledFactors: [] };
    const { ports, enroll } = portsWith({
      resolveBootUser: vi.fn(() => Promise.resolve(user))
    });
    enroll.mockRejectedValueOnce(new Error('raw'));
    await expect(completeGoogleSignIn(ports)).rejects.toMatchObject({
      totpEnrollment: true
    });
  });

  it('does not create a server session when TOTP resolveSignIn fails', async () => {
    const mfaError = Object.assign(new Error('mfa'), {
      code: 'auth/multi-factor-auth-required'
    });
    const resolveError = Object.assign(new Error('invalid code'), {
      code: 'auth/invalid-verification-code'
    });
    const resolveSignIn = vi.fn(() => Promise.reject(resolveError));
    const { ports } = portsWith({
      getRedirectResult: vi.fn(() => Promise.reject(mfaError)),
      getMultiFactorResolver: vi.fn(() => ({
        hints: [{ factorId: 'totp', uid: 'factor_synthetic_001' }],
        resolveSignIn
      }))
    });

    await expect(completeGoogleSignIn(ports)).rejects.toMatchObject({
      code: 'auth/invalid-verification-code'
    });
    // 輸錯可以重試，但次數有上限；用完才回到重新登入。
    expect(resolveSignIn).toHaveBeenCalledTimes(3);
    expect(ports.getIdToken).not.toHaveBeenCalled();
    expect(ports.createCalendarSession).not.toHaveBeenCalled();
  });

  // hosting-2：輸錯動態驗證碼後，用同一個 MFA resolver 再問一次，不必整個
  // 重新走 Google 登入。
  it('re-prompts and retries the same resolver after a wrong TOTP code', async () => {
    const mfaError = Object.assign(new Error('mfa'), {
      code: 'auth/multi-factor-auth-required'
    });
    const wrongCode = Object.assign(new Error('invalid code'), {
      code: 'auth/invalid-verification-code'
    });
    const user = {
      syntheticId: 'staff_synthetic_001',
      enrolledFactors: [{ factorId: 'totp' }]
    };
    const resolveSignIn = vi
      .fn()
      .mockRejectedValueOnce(wrongCode)
      .mockResolvedValueOnce({ user });
    const getMultiFactorResolver = vi.fn(() => ({
      hints: [{ factorId: 'totp', uid: 'factor_synthetic_001' }],
      resolveSignIn
    }));
    const { ports, promptTotp, createCalendarSession } = portsWith({
      getRedirectResult: vi.fn(() => Promise.reject(mfaError)),
      getMultiFactorResolver,
      resolveBootUser: vi.fn(
        ({ redirectResult }: { redirectResult?: { user?: unknown } }) =>
          Promise.resolve(redirectResult?.user ?? null)
      )
    });

    await expect(completeGoogleSignIn(ports)).resolves.toMatchObject({
      outcome: CALENDAR_PILOT_AUTH_OUTCOME.AUTHENTICATED
    });
    expect(getMultiFactorResolver).toHaveBeenCalledTimes(1);
    expect(promptTotp).toHaveBeenCalledTimes(2);
    expect(promptTotp.mock.calls).toEqual([
      [],
      [{ error: REAUTH_TOTP_MESSAGES.wrong }]
    ]);
    expect(resolveSignIn).toHaveBeenCalledTimes(2);
    expect(createCalendarSession).toHaveBeenCalledTimes(1);
  });

  it('does not retry a TOTP failure that is not a wrong code', async () => {
    const mfaError = Object.assign(new Error('mfa'), {
      code: 'auth/multi-factor-auth-required'
    });
    const resolveSignIn = vi.fn(() =>
      Promise.reject(
        Object.assign(new Error('throttled'), {
          code: 'auth/too-many-requests'
        })
      )
    );
    const { ports, promptTotp } = portsWith({
      getRedirectResult: vi.fn(() => Promise.reject(mfaError)),
      getMultiFactorResolver: vi.fn(() => ({
        hints: [{ factorId: 'totp', uid: 'factor_synthetic_001' }],
        resolveSignIn
      }))
    });
    await expect(completeGoogleSignIn(ports)).rejects.toMatchObject({
      code: 'auth/too-many-requests'
    });
    expect(promptTotp).toHaveBeenCalledTimes(1);
  });

  it('returns not_authenticated when no Firebase user is present', async () => {
    const { ports, getIdToken, createCalendarSession } = portsWith();
    await expect(completeGoogleSignIn(ports)).resolves.toEqual({
      outcome: CALENDAR_PILOT_AUTH_OUTCOME.NOT_AUTHENTICATED
    });
    expect(getIdToken).not.toHaveBeenCalled();
    expect(createCalendarSession).not.toHaveBeenCalled();
  });
});

describe('registerCalendarPilotReauthenticationBridge', () => {
  it('starts the token provider synchronously and returns a correlated token', async () => {
    const target = new EventTarget();
    const provider = vi.fn(() => Promise.resolve('synthetic-fresh-token'));
    let result: unknown;
    target.addEventListener('beauessence:reauth-result', (event) => {
      result = (event as CustomEvent).detail;
    });
    const unregister = registerCalendarPilotReauthenticationBridge({
      target,
      getFreshIdToken: provider
    });

    target.dispatchEvent(
      new CustomEvent('beauessence:reauth-request', {
        detail: { requestId: 'request_synthetic_001' }
      })
    );
    expect(provider).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(result).toEqual({
      requestId: 'request_synthetic_001',
      idToken: 'synthetic-fresh-token'
    });
    unregister();
  });

  it('returns a generic error and never exposes provider error text', async () => {
    const target = new EventTarget();
    let result: unknown;
    target.addEventListener('beauessence:reauth-result', (event) => {
      result = (event as CustomEvent).detail;
    });
    const unregister = registerCalendarPilotReauthenticationBridge({
      target,
      getFreshIdToken: () =>
        Promise.reject(new Error('private provider detail'))
    });

    target.dispatchEvent(
      new CustomEvent('beauessence:reauth-request', {
        detail: { requestId: 'request_synthetic_002' }
      })
    );
    await Promise.resolve();
    expect(result).toEqual({
      requestId: 'request_synthetic_002',
      error: '重新登入未完成'
    });
    expect(JSON.stringify(result)).not.toContain('private provider detail');
    unregister();
  });

  it('passes through only an error that carries a userMessage (F-W12-33)', async () => {
    const target = new EventTarget();
    const results: unknown[] = [];
    target.addEventListener('beauessence:reauth-result', (event) => {
      results.push((event as CustomEvent).detail);
    });
    const unregister = registerCalendarPilotReauthenticationBridge({
      target,
      getFreshIdToken: vi
        .fn()
        .mockRejectedValueOnce(
          Object.assign(new Error('internal detail'), {
            userMessage: '驗證碼連續輸錯三次，請再按一次按鈕重新登入。'
          })
        )
        .mockRejectedValueOnce(new Error('internal detail'))
    });
    for (const requestId of ['request_a', 'request_b']) {
      target.dispatchEvent(
        new CustomEvent('beauessence:reauth-request', {
          detail: { requestId }
        })
      );
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(results).toEqual([
      {
        requestId: 'request_a',
        error: '驗證碼連續輸錯三次，請再按一次按鈕重新登入。'
      },
      { requestId: 'request_b', error: '重新登入未完成' }
    ]);
    unregister();
  });

  it('discards the token if the correlated request was cancelled', async () => {
    const target = new EventTarget();
    let resolveToken: ((token: string) => void) | undefined;
    const provider = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveToken = resolve;
        })
    );
    const results: unknown[] = [];
    target.addEventListener('beauessence:reauth-result', (event) => {
      results.push((event as CustomEvent).detail);
    });
    const unregister = registerCalendarPilotReauthenticationBridge({
      target,
      getFreshIdToken: provider
    });

    target.dispatchEvent(
      new CustomEvent('beauessence:reauth-request', {
        detail: { requestId: 'request_synthetic_003' }
      })
    );
    target.dispatchEvent(
      new CustomEvent('beauessence:reauth-cancel', {
        detail: { requestId: 'request_synthetic_003' }
      })
    );
    resolveToken?.('late-synthetic-token');
    await Promise.resolve();
    expect(provider).toHaveBeenCalledTimes(1);
    expect(results).toEqual([]);
    unregister();
  });
});

describe('abandonFirebaseClientSession', () => {
  it('clears bootstrap keys even when signOut fails', async () => {
    const storage = memoryStorage({ calPilotCsrf: 'csrf_stale' });
    await expect(
      abandonFirebaseClientSession({
        signOut: () => Promise.reject(new Error('sign-out-failed')),
        storage
      })
    ).rejects.toThrow('sign-out-failed');
    expect(storage.getItem('calPilotCsrf')).toBeNull();
  });
});

// 剛登入、接著要整頁重新載入：確認照做，但不通知別的程式，工作臺才不會先畫一次。
it('verifies without telling anyone when asked not to publish', async () => {
  const role = OPERATIONAL_ROLES[0];
  invalidateCalendarPilotAuthority();
  const storage = memoryStorage({
    calPilotCsrf: 'csrf_test',
    calPilotRole: role
  });
  const told = vi.fn();
  const stop = subscribeCalendarPilotClientAuthority(told);
  const me = (actorId: string) => () =>
    Promise.resolve(Response.json({ actorId, actorRole: role }));
  const ask = (actorId: string) =>
    verifyCalendarPilotClientSession('opaque_staff', {
      storage,
      fetchImpl: me(actorId),
      publish: false
    });
  await expect(ask('opaque_staff')).resolves.toMatchObject({
    actorId: 'opaque_staff'
  });
  expect(calendarPilotVerifiedActor()).toBeUndefined();
  expect(told).not.toHaveBeenCalled();
  // 不是同一個人：照樣確認不過，登入狀態清掉。
  await expect(ask('someone_else')).resolves.toBeUndefined();
  expect(storage.getItem('calPilotCsrf')).toBeNull();
  stop();
});

describe('verifyCalendarPilotClientSession transient failures (web-workbench-3-4)', () => {
  const session = () =>
    memoryStorage({
      calPilotCsrf: 'csrf_test',
      calPilotRole: OPERATIONAL_ROLES[0]
    });

  it('keeps the session and throws a retryable error when the network drops', async () => {
    const storage = session();
    await expect(
      verifyCalendarPilotClientSession('opaque_staff', {
        storage,
        fetchImpl: () => Promise.reject(new TypeError('Failed to fetch'))
      })
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR', transient: true });
    expect(storage.getItem('calPilotCsrf')).toBe('csrf_test');
  });

  it.each([502, 503, 429])(
    'keeps the session on a %i without reading the body',
    async (status) => {
      const storage = session();
      const json = vi.fn(() => Promise.reject(new SyntaxError('<html>')));
      await expect(
        verifyCalendarPilotClientSession('opaque_staff', {
          storage,
          fetchImpl: () => Promise.resolve({ ok: false, status, json })
        })
      ).rejects.toMatchObject({ status, transient: true });
      expect(json).not.toHaveBeenCalled();
      expect(storage.getItem('calPilotCsrf')).toBe('csrf_test');
    }
  );

  it('still clears the session on a definitive 401', async () => {
    const storage = session();
    await expect(
      verifyCalendarPilotClientSession('opaque_staff', {
        storage,
        fetchImpl: () =>
          Promise.resolve({
            ok: false,
            status: 401,
            json: () => Promise.resolve({})
          })
      })
    ).resolves.toBeUndefined();
    expect(storage.getItem('calPilotCsrf')).toBeNull();
  });

  it('does not keep a session once a logout or a newer sign-in started during the request', async () => {
    const loggingOut = session();
    await expect(
      verifyCalendarPilotClientSession('opaque_staff', {
        storage: loggingOut,
        fetchImpl: () => {
          loggingOut.setItem(CALENDAR_PILOT_LOGOUT_GUARD_KEY, '1');
          return Promise.reject(new TypeError('Failed to fetch'));
        }
      })
    ).resolves.toBeUndefined();
    expect(loggingOut.getItem('calPilotCsrf')).toBeNull();

    const superseded = session();
    await expect(
      verifyCalendarPilotClientSession('opaque_staff', {
        storage: superseded,
        fetchImpl: () => {
          invalidateCalendarPilotAuthority();
          return Promise.resolve({
            ok: false,
            status: 503,
            json: () => Promise.resolve({})
          });
        }
      })
    ).resolves.toBeUndefined();
  });
});

describe('shouldHydrateCalendarPilotWorkbench', () => {
  it('hydrates only with server-bound CSRF and no logout guard', async () => {
    const verifiedStorage = memoryStorage({
      calPilotCsrf: 'csrf_test',
      calPilotRole: OPERATIONAL_ROLES[0]
    });
    await verifyCalendarPilotClientSession('opaque_staff', {
      storage: verifiedStorage,
      fetchImpl: async () =>
        Promise.resolve({
          ok: true,
          json: async () =>
            Promise.resolve({
              actorId: 'opaque_staff',
              actorRole: OPERATIONAL_ROLES[0]
            })
        })
    });
    expect(shouldHydrateCalendarPilotWorkbench(verifiedStorage)).toBe(true);
    expect(shouldHydrateCalendarPilotWorkbench(memoryStorage())).toBe(false);
    expect(
      shouldHydrateCalendarPilotWorkbench(
        memoryStorage({
          calPilotCsrf: 'csrf_test',
          [CALENDAR_PILOT_LOGOUT_GUARD_KEY]: '1'
        })
      )
    ).toBe(false);
  });
});

describe('teardownCalendarPilotSessions', () => {
  it('awaits delayed DELETE before signOut and reload-ready success', async () => {
    const storage = memoryStorage({
      calPilotCsrf: 'csrf_test',
      calPilotRole: 'manager',
      unrelated: 'keep'
    });
    let releaseDelete: (value?: unknown) => void = () => undefined;
    const deleteServerSession = vi.fn(
      () =>
        new Promise((resolve) => {
          releaseDelete = resolve;
        })
    );
    const signOut = vi.fn(() => Promise.resolve());
    const pending = teardownCalendarPilotSessions({
      deleteServerSession,
      signOut,
      storage
    });
    await Promise.resolve();
    expect(isCalendarPilotLogoutInProgress(storage)).toBe(true);
    expect(shouldHydrateCalendarPilotWorkbench(storage)).toBe(false);
    expect(signOut).not.toHaveBeenCalled();
    expect(storage.getItem('calPilotCsrf')).toBeNull();
    releaseDelete();
    await expect(pending).resolves.toEqual({
      serverTerminated: true,
      firebaseSignedOut: true,
      clientStateCleared: true
    });
    expect(deleteServerSession).toHaveBeenCalledTimes(1);
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(storage.getItem('calPilotCsrf')).toBeNull();
    expect(storage.getItem('calPilotRole')).toBeNull();
    expect(storage.getItem('unrelated')).toBe('keep');
    expect(isCalendarPilotLogoutInProgress(storage)).toBe(false);
  });

  it('signs out and clears client state when DELETE fails without claiming success', async () => {
    const storage = memoryStorage({
      calPilotCsrf: 'csrf_test',
      calPilotRole: 'front_desk'
    });
    const signOut = vi.fn(() => Promise.resolve());
    await expect(
      teardownCalendarPilotSessions({
        deleteServerSession: () => Promise.reject(new Error('delete-failed')),
        signOut,
        storage
      })
    ).rejects.toMatchObject({
      code: 'CALENDAR_PILOT_LOGOUT_INCOMPLETE',
      // SIGNOUT-CLEAR-ON-FAILURE-2026-12-21: workbench and calendar review
      // share this notice, including the advice to have a manager disable
      // the account.
      message: CALENDAR_PILOT_LOGOUT_INCOMPLETE_TEXT,
      calendarPilotLogout: {
        serverTerminated: false,
        firebaseSignedOut: true,
        clientStateCleared: true
      }
    });
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(storage.getItem('calPilotCsrf')).toBeNull();
    expect(isCalendarPilotLogoutInProgress(storage)).toBe(true);
    expect(shouldHydrateCalendarPilotWorkbench(storage)).toBe(false);
  });

  it('clears bootstrap keys when signOut fails and does not claim success', async () => {
    const storage = memoryStorage({ calPilotCsrf: 'csrf_test' });
    await expect(
      teardownCalendarPilotSessions({
        deleteServerSession: () => Promise.resolve(),
        signOut: () => Promise.reject(new Error('sign-out-failed')),
        storage
      })
    ).rejects.toMatchObject({
      code: 'CALENDAR_PILOT_LOGOUT_INCOMPLETE',
      calendarPilotLogout: {
        serverTerminated: true,
        firebaseSignedOut: false,
        clientStateCleared: true
      }
    });
    expect(storage.getItem('calPilotCsrf')).toBeNull();
    expect(isCalendarPilotLogoutInProgress(storage)).toBe(true);
  });

  it('joins a duplicate click onto the in-flight teardown', async () => {
    const storage = memoryStorage({ calPilotCsrf: 'csrf_test' });
    let releaseDelete: (value?: unknown) => void = () => undefined;
    const deleteServerSession = vi.fn(
      () =>
        new Promise((resolve) => {
          releaseDelete = resolve;
        })
    );
    const signOut = vi.fn(() => Promise.resolve());
    const first = teardownCalendarPilotSessions({
      deleteServerSession,
      signOut,
      storage
    });
    const second = teardownCalendarPilotSessions({
      deleteServerSession,
      signOut,
      storage
    });
    expect(second).toBe(first);
    releaseDelete();
    await expect(first).resolves.toMatchObject({ serverTerminated: true });
    await expect(second).resolves.toMatchObject({ serverTerminated: true });
    expect(deleteServerSession).toHaveBeenCalledTimes(1);
    expect(signOut).toHaveBeenCalledTimes(1);
  });
});

describe('deleteCalendarPilotServerSession', () => {
  it('awaits a credentialed DELETE and does not treat HTTP failure as success', async () => {
    const storage = memoryStorage({ calPilotCsrf: 'csrf_test' });
    const fetch = vi.fn(() =>
      Promise.resolve({
        ok: false,
        json: () =>
          Promise.resolve({
            error: {
              message: '伺服器工作階段未能結束。',
              code: 'INTERNAL_ERROR'
            }
          })
      })
    );
    await expect(
      deleteCalendarPilotServerSession({ fetch, storage })
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(fetch).toHaveBeenCalledWith('/v1/calendar-session', {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        'X-CSRF-Token': 'csrf_test'
      }
    });
  });
});

describe('runWorkbenchCalendarPilotLogout', () => {
  it('retains the DELETE CSRF header after locking and clearing local authority', async () => {
    const storage = memoryStorage({ calPilotCsrf: 'csrf_test' });
    const fetch = vi.fn(() => {
      expect(storage.getItem('calPilotCsrf')).toBeNull();
      expect(isCalendarPilotLogoutInProgress(storage)).toBe(true);
      return Promise.resolve({ ok: true });
    });
    await runWorkbenchCalendarPilotLogout({
      fetch,
      storage,
      post: vi.fn(() => Promise.resolve()),
      render: vi.fn(),
      importClient: () =>
        Promise.resolve({
          signOutCalendarPilotFirebase: () => Promise.resolve()
        })
    });
    expect(fetch).toHaveBeenCalledWith('/v1/calendar-session', {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: { Accept: 'application/json', 'X-CSRF-Token': 'csrf_test' }
    });
    expect(storage.getItem('calPilotCsrf')).toBeNull();
  });

  // F-1201-09：伺服器工作階段結束後，本機登出的線上重讀會 401。那個失敗曾讓
  // 整個登出被當成失敗，呼叫端不重新載入，畫面停在空白。
  it('resolves for a reload once the server session ended even if the local logout read fails', async () => {
    const storage = memoryStorage({ calPilotCsrf: 'csrf_test' });
    const post = vi.fn(() =>
      Promise.reject(
        Object.assign(new Error('unauthenticated'), {
          code: 'UNAUTHENTICATED'
        })
      )
    );
    const render = vi.fn();
    await expect(
      runWorkbenchCalendarPilotLogout({
        fetch: () => Promise.resolve({ ok: true }),
        storage,
        post,
        render,
        importClient: () =>
          Promise.resolve({
            signOutCalendarPilotFirebase: () => Promise.resolve()
          })
      })
    ).resolves.toBeUndefined();
    expect(post).toHaveBeenCalledWith('/workspace/logout');
    expect(isCalendarPilotLogoutInProgress(storage)).toBe(false);
  });

  // web-workbench-3-8：失敗後分頁留著登出鎖；同一個流程再跑一次（伺服器 DELETE
  // 只認 cookie、不需已被清掉的 CSRF）成功就解鎖。
  it('can be retried after a failed teardown and then clears the logout guard', async () => {
    const storage = memoryStorage({ calPilotCsrf: 'csrf_test' });
    const ports = {
      storage,
      post: vi.fn(() => Promise.resolve()),
      render: vi.fn(),
      importClient: () =>
        Promise.resolve({
          signOutCalendarPilotFirebase: () => Promise.resolve()
        })
    };
    await expect(
      runWorkbenchCalendarPilotLogout({
        ...ports,
        fetch: () => Promise.reject(new Error('offline'))
      })
    ).rejects.toMatchObject({ code: 'CALENDAR_PILOT_LOGOUT_INCOMPLETE' });
    expect(isCalendarPilotLogoutInProgress(storage)).toBe(true);

    const fetch = vi.fn(() => Promise.resolve({ ok: true }));
    await runWorkbenchCalendarPilotLogout({ ...ports, fetch });
    expect(fetch).toHaveBeenCalledWith('/v1/calendar-session', {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' }
    });
    expect(isCalendarPilotLogoutInProgress(storage)).toBe(false);
  });

  it('locks local chrome when DELETE fails and still signs out', async () => {
    const storage = memoryStorage({ calPilotCsrf: 'csrf_test' });
    const post = vi.fn(() => Promise.resolve());
    const render = vi.fn();
    const signOut = vi.fn(() => Promise.resolve());
    await expect(
      runWorkbenchCalendarPilotLogout({
        fetch: () => Promise.reject(new Error('delete-failed')),
        storage,
        post,
        render,
        importClient: () =>
          Promise.resolve({ signOutCalendarPilotFirebase: signOut })
      })
    ).rejects.toMatchObject({ code: 'CALENDAR_PILOT_LOGOUT_INCOMPLETE' });
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/workspace/logout');
    expect(render).toHaveBeenCalledTimes(1);
    expect(storage.getItem('calPilotCsrf')).toBeNull();
  });
});

describe('登入成立的那一刻', () => {
  it('換到下一次登入，之前送出的請求都不算在它上面', async () => {
    const before = calendarPilotAuthenticationGeneration();
    let during: number | undefined;
    const { ports, storage } = portsWith({
      loginSecondFactor: 'none',
      getRedirectResult: vi.fn(() => Promise.resolve({ user: {} })),
      createCalendarSession: vi.fn(() => {
        during = calendarPilotAuthenticationGeneration();
        return Promise.resolve({ csrfToken: 'csrf_test', role: 'manager' });
      })
    });
    expect(await completeGoogleSignIn(ports)).toMatchObject({
      outcome: CALENDAR_PILOT_AUTH_OUTCOME.AUTHENTICATED
    });
    expect(during).toBe(before);
    expect(calendarPilotAuthenticationGeneration()).toBe(before + 1);
    expect(storage.getItem('calPilotCsrf')).toBe('csrf_test');
  });

  it('伺服器沒有收下就不算登入成立', async () => {
    const { ports, storage } = portsWith({
      loginSecondFactor: 'none',
      getRedirectResult: vi.fn(() => Promise.resolve({ user: {} })),
      createCalendarSession: vi.fn(() => Promise.reject(new Error('offline')))
    });
    const before = calendarPilotAuthenticationGeneration();
    await expect(completeGoogleSignIn(ports)).rejects.toThrow('offline');
    expect(calendarPilotAuthenticationGeneration()).toBe(before);
    expect(storage.getItem('calPilotCsrf')).toBeNull();
  });
});
