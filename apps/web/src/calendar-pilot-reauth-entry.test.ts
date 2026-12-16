import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Real entry, boot, bridge and authority modules; only Firebase and the code
// dialog are synthetic. Like the real SDK, finishing the MFA step rewrites the
// same user object to whichever account was picked.
const google = vi.hoisted(() => ({
  user: { uid: 'uid_a' },
  picked: 'uid_a',
  popups: [] as unknown[],
  beforeFinish: undefined as (() => void) | undefined
}));
const calls = vi.hoisted(() => ({
  ended: [] as string[],
  signOut: 0,
  deleted: 0,
  deleteFails: false,
  reloads: 0
}));

vi.mock('firebase/app', () => ({
  getApps: () => [{ name: 'calendar-pilot' }]
}));
vi.mock('firebase/auth', async (importOriginal) =>
  Object.assign({}, await importOriginal(), {
    getAuth: () => ({ currentUser: google.user }),
    signOut: () => {
      calls.signOut += 1;
      return Promise.resolve();
    },
    reauthenticateWithPopup: (
      _user: unknown,
      provider: { getCustomParameters: () => unknown }
    ) => {
      google.popups.push(provider.getCustomParameters());
      return Promise.reject(
        Object.assign(new Error('mfa'), {
          code: 'auth/multi-factor-auth-required'
        })
      );
    },
    getMultiFactorResolver: () => ({
      hints: [{ factorId: 'totp', uid: 'factor_1' }],
      resolveSignIn: () => {
        google.beforeFinish?.();
        google.user.uid = google.picked;
        const token = `token_${google.picked}`;
        return Promise.resolve({
          user: { getIdToken: () => Promise.resolve(token) }
        });
      }
    }),
    TotpMultiFactorGenerator: {
      FACTOR_ID: 'totp',
      assertionForSignIn: () => ({})
    }
  })
);
vi.mock('./reauth-totp-dialog.js', () => ({
  promptReauthTotp: ({
    verify
  }: {
    verify: (code: string) => Promise<string>;
  }) => verify('123456')
}));

vi.mock('../public/modules/session-ended.js', () => ({
  showSessionEnded: (reason: string) => calls.ended.push(reason)
}));

const CANCEL = 'beauessence:reauth-cancel';
let sequence = 0;

/** One press in the business area: same events as business-reauth.js. */
function press(picked: string, { cancelAfterCode = false } = {}) {
  google.picked = picked;
  sequence += 1;
  const requestId = `request_${sequence}`;
  google.beforeFinish = cancelAfterCode
    ? () =>
        window.dispatchEvent(new CustomEvent(CANCEL, { detail: { requestId } }))
    : undefined;
  return new Promise<{ idToken?: string; error?: string }>((resolve) => {
    window.addEventListener(
      'beauessence:reauth-result',
      (event) => resolve((event as CustomEvent<{ idToken?: string }>).detail),
      { once: true }
    );
    window.dispatchEvent(
      new CustomEvent('beauessence:reauth-request', { detail: { requestId } })
    );
    if (cancelAfterCode) setTimeout(() => resolve({ error: 'cancelled' }), 0);
  });
}

describe('workbench reauthentication keeps the server-verified account', () => {
  beforeAll(async () => {
    const values: Record<string, string> = {
      calPilotCsrf: 'synthetic_csrf',
      calPilotRole: 'manager'
    };
    const classList = { add: vi.fn(), remove: vi.fn() };
    const root = { addEventListener: vi.fn(), remove: vi.fn(), innerHTML: '' };
    vi.stubGlobal('location', {
      pathname: '/staff',
      search: '',
      reload: () => {
        calls.reloads += 1;
      }
    });
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => values[key] ?? null,
      setItem: (key: string, value: string) => {
        values[key] = value;
      },
      removeItem: (key: string) => {
        delete values[key];
      }
    });
    vi.stubGlobal('document', {
      documentElement: { classList },
      createElement: () => root,
      body: { append: vi.fn() }
    });
    vi.stubGlobal('fetch', (_url: string, options?: { method?: string }) => {
      const deleting = options?.method === 'DELETE';
      if (deleting) calls.deleted += 1;
      const ok = !(deleting && calls.deleteFails);
      return Promise.resolve({
        ok,
        status: ok ? 200 : 503,
        json: () => Promise.resolve({ actorId: 'uid_a', actorRole: 'manager' })
      });
    });
    await import('./calendar-pilot-entry.js');
    await vi.waitFor(() => expect(root.remove).toHaveBeenCalledOnce());
  });

  // Each case starts signed in again: the wrong-account cases end the session.
  beforeEach(async () => {
    const { approveCalendarPilotAuthority } =
      await import('../public/modules/calendar-pilot-authority.js');
    window.dispatchEvent(new Event('beauessence:reauth-discard'));
    sessionStorage.removeItem('calPilotOut');
    sessionStorage.setItem('calPilotCsrf', 'synthetic_csrf');
    sessionStorage.setItem('calPilotRole', 'manager');
    approveCalendarPilotAuthority({
      actorId: 'uid_a',
      actorRole: 'manager',
      csrfToken: 'synthetic_csrf'
    });
    google.user.uid = 'uid_a';
    google.popups.length = 0;
    Object.assign(calls, {
      ended: [],
      signOut: 0,
      deleted: 0,
      deleteFails: false,
      reloads: 0
    });
  });

  it.each([false, true])(
    'signs out when another account was picked (cancelled afterwards: %s)',
    async (cancelAfterCode) => {
      expect(await press('uid_b', { cancelAfterCode })).toHaveProperty('error');
      await vi.waitFor(() => expect(calls.signOut).toBe(1));
      expect(calls.deleted).toBe(1);
      expect(calls.ended).toEqual([expect.stringContaining('登出')]);
      expect(calls.reloads).toBe(0);
      expect(sessionStorage.getItem('calPilotCsrf')).toBeNull();
      // No verified actor is left, so nothing can open Google again.
      google.popups.length = 0;
      expect(await press('uid_a')).toHaveProperty('error');
      expect(google.popups).toHaveLength(0);
    }
  );

  it('reloads into the retry screen when the sign-out does not finish', async () => {
    calls.deleteFails = true;
    await press('uid_b');
    await vi.waitFor(() => expect(calls.reloads).toBe(1));
    expect(sessionStorage.getItem('calPilotOut')).toBe('1');
  });

  it('keeps the session when the same account is picked', async () => {
    expect(await press('uid_a')).toMatchObject({ idToken: 'token_uid_a' });
    expect(calls).toMatchObject({ ended: [], signOut: 0, deleted: 0 });
  });

  it('always shows the Google account chooser', async () => {
    await press('uid_a');
    expect(google.popups).toEqual([{ prompt: 'select_account' }]);
  });

  it('opens no Google window once the verified session is gone', async () => {
    const { invalidateCalendarPilotAuthority } =
      await import('../public/modules/calendar-pilot-authority.js');
    invalidateCalendarPilotAuthority();
    expect(await press('uid_a')).toHaveProperty('error');
    expect(google.popups).toHaveLength(0);
  });
});
