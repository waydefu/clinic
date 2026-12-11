import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  firstAuthStateChanged,
  resolveBootUser
} from '../public/modules/pilot-auth-state.js';
import { CALENDAR_PILOT_AUTH_OUTCOME } from '../public/modules/pilot-google-totp-session.js';
import {
  REAUTH_REUSE_MS,
  bootCalendarPilot,
  createReauthReuse,
  isRecoverableLoadError,
  normalizeTotpCode,
  signInErrorMessage
} from './calendar-pilot-boot.js';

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
  vi.stubGlobal('location', {
    pathname: '/staff',
    search: options.search ?? '?calendarPilot=1',
    reload: vi.fn()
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
              : {}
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
  return { ops, storage, boot: () => bootCalendarPilot(ops) };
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
    ['auth/too-many-requests', '嘗試次數過多'],
    ['auth/code-expired', '驗證碼已過期'],
    ['auth/invalid-verification-code', '驗證碼不正確']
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
