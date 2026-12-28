import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  firstAuthStateChanged,
  resolveBootUser
} from '../public/modules/pilot-auth-state.js';
import {
  calendarPilotVerifiedActor,
  invalidateCalendarPilotAuthority
} from '../public/modules/calendar-pilot-authority.js';
import {
  CALENDAR_PILOT_AUTH_OUTCOME,
  clearCalendarPilotClientAuthState
} from '../public/modules/pilot-google-totp-session.js';
import {
  REAUTH_REUSE_MS,
  bootCalendarPilot,
  createReauthReuse,
  obtainFreshIdToken,
  isRecoverableLoadError,
  normalizeTotpCode,
  signInErrorMessage
} from './calendar-pilot-boot.js';
import { totpHelp } from './totp-help.js';

function backendWith(overrides = {}) {
  return {
    redirectResult: null,
    onAuthStateChanged: () => () => {},
    currentUser: () => null,
    ...overrides
  };
}

describe('firstAuthStateChanged', () => {
  it('resolves with the first firing and ignores later ones', async () => {
    const listeners: Array<(user: unknown) => void> = [];
    const unsubscribe = vi.fn();
    const pending = firstAuthStateChanged(
      (callback: (user: unknown) => void) => {
        listeners.push(callback);
        return unsubscribe;
      }
    );

    listeners[0]?.('restored_user');
    listeners[0]?.('second_user');

    await expect(pending).resolves.toBe('restored_user');
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('normalizes a null firing to null', async () => {
    await expect(
      firstAuthStateChanged((callback: (user: unknown) => void) => {
        callback(null);
        return () => {};
      })
    ).resolves.toBe(null);
  });
});

describe('resolveBootUser', () => {
  it('takes the redirect user without waiting for the state subscription', async () => {
    const onAuthStateChanged = vi.fn(() => () => {});
    const user = await resolveBootUser(
      backendWith({
        redirectResult: { user: 'redirect_user' },
        onAuthStateChanged
      })
    );

    expect(user).toBe('redirect_user');
    expect(onAuthStateChanged).not.toHaveBeenCalled();
  });

  it('waits for the first state firing when there is no redirect user', async () => {
    const order: Array<string> = [];
    const user = await resolveBootUser(
      backendWith({
        redirectResult: null,
        onAuthStateChanged: (callback: (user: unknown) => void) => {
          order.push('subscribe');
          callback('restored_user');
          return () => {};
        },
        currentUser: () => {
          order.push('read');
          return 'restored_user';
        }
      })
    );

    expect(user).toBe('restored_user');
    expect(order).toEqual(['subscribe', 'read']);
  });

  it('returns null when neither redirect nor restored state has a user', async () => {
    const user = await resolveBootUser(
      backendWith({
        onAuthStateChanged: (callback: (user: unknown) => void) => {
          callback(null);
          return () => {};
        }
      })
    );

    expect(user).toBe(null);
  });
});

// Synthetic storage and responses only; Firebase and the DOM are injected.
function bootHarness(options: {
  readonly render?: () => Promise<void>;
  readonly signIn?: () => Promise<unknown>;
  readonly values?: Record<string, string>;
  readonly search?: string;
  readonly clientConfig?: Record<string, unknown>;
}) {
  const values: Record<string, string> = options.values ?? {
    calPilotCsrf: 'synthetic_csrf',
    calPilotRole: 'manager'
  };
  const storage = {
    getItem: (key: string) => values[key] ?? null,
    setItem: (key: string, value: string) => {
      values[key] = value;
    },
    removeItem: (key: string) => {
      delete values[key];
    }
  };
  const reload = vi.fn();
  vi.stubGlobal('location', {
    pathname: '/staff',
    search: options.search ?? '?calendarPilot=1',
    reload
  });
  vi.stubGlobal('sessionStorage', storage);
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', {
    documentElement: { classList: { add: vi.fn(), remove: vi.fn() } }
  });
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            url.endsWith('/me')
              ? { actorId: 'synthetic_actor', actorRole: 'manager' }
              : (options.clientConfig ?? {})
          )
      })
    )
  );
  const ops = {
    initializeAuth: () => ({ currentUser: { uid: 'synthetic_actor' } }),
    mountRoot: vi.fn(),
    setCsrfToken: vi.fn(),
    registerReauthBridge: vi.fn(),
    bootStatusView: vi.fn(),
    showLogin: vi.fn(),
    showLoadError: vi.fn(),
    showLogoutLocked: vi.fn(),
    renderApplication: vi.fn(options.render ?? (() => Promise.resolve())),
    handoffToStaffWorkbench: vi.fn(() => Promise.resolve()),
    awaitFirstAuthState: () => Promise.resolve(null),
    completeGoogleSignIn: vi.fn(
      options.signIn ??
        (() =>
          Promise.resolve({
            outcome: CALENDAR_PILOT_AUTH_OUTCOME.NOT_AUTHENTICATED
          }))
    )
  };
  return { ops, storage, reload, boot: () => bootCalendarPilot(ops) };
}

function httpError(status: number) {
  return Object.assign(new Error('服務暫時無法使用，請稍後再試。'), {
    status,
    code: 'SERVICE_UNAVAILABLE'
  });
}

describe('bootCalendarPilot load and sign-in failures', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['a 503', httpError(503)],
    [
      'a network failure',
      Object.assign(new Error('網路連線中斷'), { code: 'NETWORK_ERROR' })
    ]
  ])(
    'keeps the verified session and shows a retry for %s (A7)',
    async (_label, failure) => {
      const run = bootHarness({ render: () => Promise.reject(failure) });
      await run.boot();
      expect(run.ops.showLoadError).toHaveBeenCalledOnce();
      expect(run.ops.showLogin).not.toHaveBeenCalled();
      expect(run.ops.completeGoogleSignIn).not.toHaveBeenCalled();
      expect(run.storage.getItem('calPilotCsrf')).toBe('synthetic_csrf');
    }
  );

  it.each([
    ['a real 401', httpError(401)],
    ['a 403', httpError(403)],
    ['an error with no HTTP status', new Error('合成的非 HTTP 錯誤')]
  ])(
    'sends %s back to sign-in and clears the cached session',
    async (_label, failure) => {
      const run = bootHarness({ render: () => Promise.reject(failure) });
      await run.boot();
      expect(run.ops.showLoadError).not.toHaveBeenCalled();
      expect(run.storage.getItem('calPilotCsrf')).toBeNull();
      expect(run.ops.completeGoogleSignIn).toHaveBeenCalledOnce();
    }
  );

  it.each([
    [
      'a dropped network',
      () => Promise.reject(new TypeError('Failed to fetch'))
    ],
    [
      'a 503',
      () =>
        Promise.resolve({
          ok: false,
          status: 503,
          json: () => Promise.reject(new SyntaxError('<html>'))
        })
    ]
  ])(
    'keeps the workbench session when /me fails with %s at boot (web-workbench-3-4)',
    async (_label, me) => {
      const run = bootHarness({ search: '' });
      const reload = vi.fn();
      vi.stubGlobal('location', { pathname: '/staff', search: '', reload });
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string) =>
          url.endsWith('/me')
            ? me()
            : Promise.resolve({ ok: true, json: () => Promise.resolve({}) })
        )
      );
      await run.boot();
      expect(run.ops.showLoadError).toHaveBeenCalledOnce();
      const [, options] = run.ops.showLoadError.mock.calls[0] ?? [];
      options.retry();
      expect(reload).toHaveBeenCalledOnce();
      expect(run.ops.showLogin).not.toHaveBeenCalled();
      expect(run.ops.completeGoogleSignIn).not.toHaveBeenCalled();
      expect(run.ops.handoffToStaffWorkbench).not.toHaveBeenCalled();
      expect(run.storage.getItem('calPilotCsrf')).toBe('synthetic_csrf');
    }
  );

  it('offers a logout retry instead of a dead Google login while a logout is unfinished', async () => {
    const run = bootHarness({ values: { calPilotOut: '1' } });
    await run.boot();
    expect(run.ops.mountRoot).toHaveBeenCalledOnce();
    expect(run.ops.showLogoutLocked).toHaveBeenCalledOnce();
    expect(run.ops.showLogin).not.toHaveBeenCalled();
  });

  it('leaves the workbench lock alone when the Calendar view was not asked for', async () => {
    const run = bootHarness({ values: { calPilotOut: '1' }, search: '' });
    await run.boot();
    expect(run.ops.mountRoot).not.toHaveBeenCalled();
    expect(run.ops.showLogoutLocked).not.toHaveBeenCalled();
  });

  it.each([
    ['a new sign-in', undefined, 'play'],
    ['a sign-in after the session expired', 'quiet', null]
  ])(
    'marks the opening motion for %s',
    async (_label, flag: string | undefined, expected) => {
      const values: Record<string, string> =
        flag === undefined ? {} : { signinMotion: flag };
      const run = bootHarness({
        search: '',
        values,
        signIn: () => {
          values.calPilotCsrf = 'synthetic_csrf';
          values.calPilotRole = 'manager';
          return Promise.resolve({
            outcome: CALENDAR_PILOT_AUTH_OUTCOME.AUTHENTICATED,
            csrfToken: 'synthetic_csrf'
          });
        }
      });
      invalidateCalendarPilotAuthority();
      await run.boot();
      // 確認過是同一個人，但工作臺等重新載入以後才打開：先畫出來又被載掉，會閃一下。
      expect(run.ops.handoffToStaffWorkbench).not.toHaveBeenCalled();
      expect(calendarPilotVerifiedActor()).toBeUndefined();
      expect(run.ops.setCsrfToken).not.toHaveBeenCalledWith('synthetic_csrf');
      expect(run.reload).toHaveBeenCalledOnce();
      expect(run.storage.getItem('signinMotion')).toBe(expected);
    }
  );

  it('offers a way on when the reload after signing in never happens', async () => {
    vi.useFakeTimers();
    try {
      const values: Record<string, string> = {};
      const run = bootHarness({
        search: '',
        values,
        signIn: () => {
          values.calPilotCsrf = 'synthetic_csrf';
          values.calPilotRole = 'manager';
          return Promise.resolve({
            outcome: CALENDAR_PILOT_AUTH_OUTCOME.AUTHENTICATED,
            csrfToken: 'synthetic_csrf'
          });
        }
      });
      await run.boot();
      vi.advanceTimersByTime(9_999);
      expect(run.ops.showLoadError).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(run.ops.showLoadError).toHaveBeenCalledOnce();
      const [, { retry }] = run.ops.showLoadError.mock.calls[0] as unknown as [
        unknown,
        { retry: () => void }
      ];
      retry();
      expect(run.reload).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens the calendar review straight away after signing in, without a reload', async () => {
    const values: Record<string, string> = {};
    const run = bootHarness({
      values,
      signIn: () => {
        values.calPilotCsrf = 'synthetic_csrf';
        values.calPilotRole = 'manager';
        return Promise.resolve({
          outcome: CALENDAR_PILOT_AUTH_OUTCOME.AUTHENTICATED,
          csrfToken: 'synthetic_csrf'
        });
      }
    });
    await run.boot();
    expect(run.ops.setCsrfToken).toHaveBeenLastCalledWith('synthetic_csrf');
    expect(calendarPilotVerifiedActor()).toMatchObject({
      actorId: 'synthetic_actor'
    });
    expect(run.ops.renderApplication).toHaveBeenCalledOnce();
    expect(run.reload).not.toHaveBeenCalled();
  });

  // 舊版 API 沒有這一欄：照樣是 undefined，登入模組當成 firebase。
  it.each([
    [{ loginSecondFactor: 'none' }, 'none'],
    [{ loginSecondFactor: 'firebase' }, 'firebase'],
    [{}, undefined]
  ])(
    'hands the server login mode of %j to the sign-in',
    async (clientConfig, loginSecondFactor) => {
      const run = bootHarness({ values: {}, clientConfig });
      await run.boot();
      expect(run.ops.completeGoogleSignIn).toHaveBeenCalledWith({
        loginSecondFactor
      });
    }
  );

  it('清掉之後要有人按登入才會登入，重新整理也一樣', async () => {
    const run = bootHarness({
      search: '',
      values: {
        calPilotAsk: '1',
        calPilotCsrf: 'synthetic_csrf',
        calPilotRole: 'manager'
      }
    });
    for (const times of [1, 2, 3]) {
      await run.boot();
      expect(run.ops.showLogin).toHaveBeenCalledTimes(times);
      expect(run.ops.showLogin).toHaveBeenLastCalledWith(
        '登入已經過期，請再登入一次。'
      );
      expect(run.ops.completeGoogleSignIn).not.toHaveBeenCalled();
      expect(run.ops.handoffToStaffWorkbench).not.toHaveBeenCalled();
      expect(run.storage.getItem('calPilotCsrf')).toBeNull();
    }

    // 按了登入（那顆按鈕會拿掉旗標），從 Google 回來照常完成。
    run.storage.removeItem('calPilotAsk');
    await run.boot();
    expect(run.ops.completeGoogleSignIn).toHaveBeenCalledOnce();
  });

  it('never shows a raw Firebase message on the login card', async () => {
    const run = bootHarness({
      values: {},
      signIn: () =>
        Promise.reject(
          Object.assign(
            new Error('Firebase: Error (auth/invalid-verification-code).'),
            { code: 'auth/invalid-verification-code' }
          )
        )
    });
    await run.boot();
    const [message] = run.ops.showLogin.mock.calls[0] ?? [];
    expect(message).toMatch(/驗證碼/);
    expect(message).not.toMatch(/Firebase|auth\//);
  });
});

describe('signInErrorMessage', () => {
  it.each([
    ['auth/too-many-requests', '試太多次了'],
    ['auth/code-expired', '驗證碼過期了'],
    ['auth/invalid-verification-code', '驗證碼不對'],
    ['auth/user-disabled', '已經停用'],
    ['auth/popup-closed-by-user', '視窗關掉了'],
    ['auth/redirect-cancelled-by-user', '視窗關掉了'],
    ['auth/user-cancelled', '視窗關掉了']
  ])('says what happened in Chinese for %s', (code, expected) => {
    const message = signInErrorMessage(
      Object.assign(new Error(`Firebase: Error (${code}).`), { code })
    );
    expect(message).toContain(expected);
    expect(message).not.toMatch(/Firebase|auth\//);
  });

  it('keeps a Chinese pilot message and replaces anything else', () => {
    expect(signInErrorMessage(new Error('登出未完成。'))).toBe('登出未完成。');
    expect(signInErrorMessage(new TypeError('Failed to fetch'))).toMatch(
      /^[^A-Za-z]*$/
    );
    expect(signInErrorMessage(undefined)).toMatch(/登入/);
  });
});

describe('normalizeTotpCode', () => {
  it.each([
    ['123 456', '123456'],
    [' 123456 ', '123456'],
    ['12 34 56', '123456']
  ])('accepts %j as the code an authenticator shows', (input, code) => {
    expect(normalizeTotpCode(input)).toBe(code);
  });

  it.each(['12345', '1234567', '12a456', ''])('refuses %j', (input) => {
    expect(normalizeTotpCode(input)).toBeUndefined();
  });
});

describe('isRecoverableLoadError', () => {
  it('keeps the session only for network failures and server errors other than 401/403', () => {
    expect(isRecoverableLoadError({ code: 'NETWORK_ERROR' })).toBe(true);
    expect(isRecoverableLoadError({ status: 503 })).toBe(true);
    expect(isRecoverableLoadError({ status: 409 })).toBe(true);
    expect(isRecoverableLoadError({ status: 401 })).toBe(false);
    expect(isRecoverableLoadError({ status: 403 })).toBe(false);
    expect(isRecoverableLoadError(new Error('x'))).toBe(false);
    expect(isRecoverableLoadError(undefined)).toBe(false);
  });
});

describe('createReauthReuse (F-W12-32 A)', () => {
  const clock = (start = 1_000_000) => {
    let now = start;
    return {
      now: () => now,
      advance: (ms: number) => {
        now += ms;
      }
    };
  };

  it('reuses the same proof for the same account inside the window', () => {
    const time = clock();
    const reuse = createReauthReuse(time.now);
    expect(reuse.get('uid_a')).toBeUndefined();
    reuse.save('uid_a', 'token_1');
    time.advance(REAUTH_REUSE_MS - 1);
    expect(reuse.get('uid_a')).toBe('token_1');
  });

  it('stops reusing from minute 8, for another account, and after clear()', () => {
    const time = clock();
    const reuse = createReauthReuse(time.now);
    reuse.save('uid_a', 'token_1');
    expect(reuse.get('uid_b')).toBeUndefined();
    time.advance(REAUTH_REUSE_MS);
    expect(reuse.get('uid_a')).toBeUndefined();
    reuse.save('uid_a', 'token_2');
    reuse.clear();
    expect(reuse.get('uid_a')).toBeUndefined();
  });
});

describe('obtainFreshIdToken (F-W12-32 wrong account and late cancel)', () => {
  const MFA = Object.assign(new Error('mfa'), {
    code: 'auth/multi-factor-auth-required'
  });
  const setup = () => {
    const user = { uid: 'uid_a' };
    const reuse = createReauthReuse();
    const events = new EventTarget();
    return { user, reuse, events };
  };

  // Firebase has already switched to the other account by then, so the session
  // has to end however the attempt finished.
  it.each([
    ['finished', undefined],
    ['finished after a cancel', 'cancel'],
    ['failed after the switch', 'fail']
  ])('ends the session once when the other account %s', async (_n, how) => {
    const { user, reuse, events } = setup();
    reuse.save('uid_b', 'token_old');
    const onWrongAccount = vi.fn();
    await expect(
      obtainFreshIdToken({
        actorId: 'uid_a',
        user,
        reuse,
        events,
        onWrongAccount,
        popup: () => Promise.reject(MFA),
        mfa: () => {
          user.uid = 'uid_b';
          if (how === 'cancel')
            events.dispatchEvent(new Event('beauessence:reauth-cancel'));
          return how === 'fail'
            ? Promise.reject(new Error('token refresh failed'))
            : Promise.resolve('token_b');
        }
      })
    ).rejects.toMatchObject({ userMessage: expect.stringContaining('登出') });
    expect(onWrongAccount).toHaveBeenCalledOnce();
    expect(reuse.get('uid_b')).toBeUndefined();
  });

  it('keeps the session when the same account cancels or fails', async () => {
    const { user, reuse, events } = setup();
    const onWrongAccount = vi.fn();
    await expect(
      obtainFreshIdToken({
        actorId: 'uid_a',
        user,
        reuse,
        events,
        onWrongAccount,
        popup: () => Promise.reject(MFA),
        mfa: () => Promise.reject(new Error('wrong code'))
      })
    ).rejects.toThrow('wrong code');
    expect(onWrongAccount).not.toHaveBeenCalled();
  });

  it('does not store or return a token when another account was picked', async () => {
    const { user, reuse, events } = setup();
    await expect(
      obtainFreshIdToken({
        actorId: 'uid_a',
        user,
        reuse,
        events,
        popup: () => {
          user.uid = 'uid_b';
          return Promise.resolve('token_b');
        },
        mfa: () => Promise.resolve('unused')
      })
    ).rejects.toMatchObject({ userMessage: expect.stringContaining('不同') });
    expect(reuse.get('uid_a')).toBeUndefined();
    expect(reuse.get('uid_b')).toBeUndefined();
  });

  it('rejects the picked-wrong-account case on the MFA path too', async () => {
    const { user, reuse, events } = setup();
    await expect(
      obtainFreshIdToken({
        actorId: 'uid_a',
        user,
        reuse,
        events,
        popup: () => Promise.reject(MFA),
        mfa: () => {
          user.uid = 'uid_b';
          return Promise.resolve('token_b');
        }
      })
    ).rejects.toMatchObject({ userMessage: expect.stringContaining('不同') });
    expect(reuse.get('uid_b')).toBeUndefined();
  });

  it('saves and returns the token for the same account', async () => {
    const { user, reuse, events } = setup();
    const token = await obtainFreshIdToken({
      actorId: 'uid_a',
      user,
      reuse,
      events,
      popup: () => Promise.resolve('token_a'),
      mfa: () => Promise.resolve('unused')
    });
    expect(token).toBe('token_a');
    expect(reuse.get('uid_a')).toBe('token_a');
  });

  it('never opens the code dialog when cancelled before the Google window finished', async () => {
    const { user, reuse, events } = setup();
    const mfa = vi.fn(() => Promise.resolve('token_a'));
    let finish!: () => void;
    const pending = obtainFreshIdToken({
      actorId: 'uid_a',
      user,
      reuse,
      events,
      popup: () =>
        new Promise((_, reject) => {
          finish = () => reject(MFA);
        }),
      mfa
    });
    events.dispatchEvent(new Event('beauessence:reauth-cancel'));
    finish();
    await expect(pending).rejects.toThrow('已取消重新登入');
    expect(mfa).not.toHaveBeenCalled();
    expect(reuse.get('uid_a')).toBeUndefined();
  });

  it('does not save a token that finished after a cancel', async () => {
    const { user, reuse, events } = setup();
    let finish!: () => void;
    const pending = obtainFreshIdToken({
      actorId: 'uid_a',
      user,
      reuse,
      events,
      popup: () =>
        new Promise((resolve) => {
          finish = () => resolve('token_a');
        }),
      mfa: () => Promise.resolve('unused')
    });
    events.dispatchEvent(new Event('beauessence:reauth-cancel'));
    finish();
    await expect(pending).rejects.toThrow('已取消重新登入');
    expect(reuse.get('uid_a')).toBeUndefined();
  });

  it('compares every attempt with the verified actor, not the mutated Firebase user', async () => {
    const { user, reuse, events } = setup();
    const pick = (uid: string) =>
      obtainFreshIdToken({
        actorId: 'uid_a',
        user,
        reuse,
        events,
        popup: () => Promise.reject(MFA),
        mfa: () => {
          user.uid = uid;
          return Promise.resolve(`token_${uid}`);
        }
      });
    const mismatch = { userMessage: expect.stringContaining('不同') };
    await expect(pick('uid_b')).rejects.toMatchObject(mismatch);
    await expect(pick('uid_b')).rejects.toMatchObject(mismatch);
    expect(reuse.get('uid_b')).toBeUndefined();
    await expect(pick('uid_a')).resolves.toBe('token_uid_a');
    expect(reuse.get('uid_a')).toBe('token_uid_a');
  });

  it('opens nothing without a verified actor', async () => {
    const { user, reuse, events } = setup();
    const popup = vi.fn(() => Promise.resolve('token_a'));
    await expect(
      obtainFreshIdToken({
        actorId: undefined,
        user,
        reuse,
        events,
        popup,
        mfa: () => Promise.resolve('unused')
      })
    ).rejects.toThrow('請先登入');
    expect(popup).not.toHaveBeenCalled();
  });
});

describe('start-up and first-time setup messages', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function page(secondRead: () => Promise<unknown>, values = {}) {
    const run = bootHarness({ values });
    const append = vi.fn();
    const status = { textContent: '', append };
    const add = vi.fn();
    vi.stubGlobal('document', {
      documentElement: { classList: { add, remove: vi.fn() } },
      getElementById: () => status,
      createElement: () => new EventTarget()
    });
    vi.stubGlobal('fetch', vi.fn(secondRead));
    return { run, status, append, add };
  }
  const failures = [
    ['the network drops', () => Promise.reject(new TypeError('offline'))],
    ['it answers 503', () => Promise.resolve({ ok: false, status: 503 })],
    [
      'the body is unreadable',
      () =>
        Promise.resolve({
          ok: true,
          json: () => Promise.reject(new SyntaxError('<html>'))
        })
    ]
  ] as const;

  it.each(failures)('offers a reload when %s', async (_label, read) => {
    const { run, status, append, add } = page(read);
    await run.boot();
    expect(status.textContent).toBe('工作臺打不開，請檢查網路後重新整理');
    expect(append).toHaveBeenCalledOnce();
    expect(add).not.toHaveBeenCalled();
    expect(run.ops.mountRoot).not.toHaveBeenCalled();
  });

  // 沒有經過 /me 驗證，工作臺不會顯示；只加 synthetic-workbench-ready 會整頁空白。
  it.each(failures)(
    'offers a reload and keeps the session of a signed-in person when %s',
    async (_label, read) => {
      const { run, status, append, add } = page(read, {
        calPilotCsrf: 'synthetic_csrf'
      });
      await run.boot();
      expect(status.textContent).toBe('工作臺打不開，請檢查網路後重新整理');
      expect(append).toHaveBeenCalledOnce();
      expect(add).not.toHaveBeenCalled();
      expect(run.storage.getItem('calPilotCsrf')).toBe('synthetic_csrf');
    }
  );

  it('leaves the page to the sign-out card when sign-out starts meanwhile', async () => {
    const { run, append, add } = page(() => {
      run.storage.setItem('calPilotOut', '1');
      return Promise.reject(new TypeError('offline'));
    });
    await run.boot();
    expect(append).not.toHaveBeenCalled();
    expect(add).toHaveBeenCalledWith('synthetic-workbench-ready');
  });

  // 工作臺同時在讀資料：登入已過期時，它的 401 會在這次讀取期間清掉登入狀態。
  it.each(failures)(
    'offers a reload when the sign-in expires meanwhile and %s',
    async (_label, read) => {
      const { run, status, append, add } = page(
        () => {
          clearCalendarPilotClientAuthState(run.storage);
          return read();
        },
        { calPilotCsrf: 'synthetic_csrf' }
      );
      await run.boot();
      expect(status.textContent).toBe('工作臺打不開，請檢查網路後重新整理');
      expect(append).toHaveBeenCalledOnce();
      expect(add).not.toHaveBeenCalled();
    }
  );

  it('goes on to sign-in when the sign-in expires during a good read', async () => {
    let reads = 0;
    const { run, append } = page(
      () => {
        reads += 1;
        if (reads === 1) clearCalendarPilotClientAuthState(run.storage);
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      },
      { calPilotCsrf: 'synthetic_csrf' }
    );
    await run.boot();
    expect(reads).toBe(2);
    expect(run.ops.mountRoot).toHaveBeenCalledOnce();
    expect(run.ops.completeGoogleSignIn).toHaveBeenCalledOnce();
    expect(append).not.toHaveBeenCalled();
  });

  it('stops when sign-out starts during a good read', async () => {
    const { run } = page(() => {
      run.storage.setItem('calPilotOut', '1');
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    });
    await run.boot();
    expect(run.ops.mountRoot).not.toHaveBeenCalled();
  });

  const setupFailure = (code: string) =>
    Object.assign(new Error('raw'), { code, totpEnrollment: true });

  it.each(['auth/invalid-verification-code', 'auth/code-expired'])(
    'says to delete the old entry first after %s during setup',
    (code) => {
      expect(signInErrorMessage(setupFailure(code))).toBe(
        '驗證器沒有設定成功，因為驗證碼不對或已經過期。請先刪掉驗證器裡原本的「一森渼」，再登入一次，加入畫面上的新金鑰。'
      );
    }
  );

  it('keeps the cause and adds the advice for other setup failures', () => {
    expect(
      signInErrorMessage(setupFailure('auth/network-request-failed'))
    ).toBe(
      '網路斷了。請確認網路，再登入一次。如果畫面出現新的金鑰，請先刪掉驗證器裡原本的「一森渼」，再加入新的。'
    );
    expect(totpHelp).toContain('請先刪掉 App 裡原本的「一森渼」');
  });
});
