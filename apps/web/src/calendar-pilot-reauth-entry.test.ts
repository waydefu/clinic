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

vi.mock('firebase/app', () => ({
  getApps: () => [{ name: 'calendar-pilot' }]
}));
vi.mock('firebase/auth', async (importOriginal) =>
  Object.assign({}, await importOriginal(), {
    getAuth: () => ({ currentUser: google.user }),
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
    vi.stubGlobal('location', { pathname: '/staff', search: '' });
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
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ actorId: 'uid_a', actorRole: 'manager' })
      })
    );
    await import('./calendar-pilot-entry.js');
    await vi.waitFor(() => expect(root.remove).toHaveBeenCalledOnce());
  });

  beforeEach(() => {
    window.dispatchEvent(new Event('beauessence:reauth-discard'));
    google.user.uid = 'uid_a';
    google.popups.length = 0;
  });

  it('accepts the right account straight after a wrong pick', async () => {
    expect((await press('uid_b')).error).toContain('不同');
    expect(await press('uid_a')).toMatchObject({ idToken: 'token_uid_a' });
    // Reused: no third Google window.
    expect(await press('uid_b')).toMatchObject({ idToken: 'token_uid_a' });
    expect(google.popups).toHaveLength(2);
  });

  it('keeps rejecting a repeated wrong pick and never stores it', async () => {
    expect((await press('uid_b')).error).toContain('不同');
    expect((await press('uid_b')).error).toContain('不同');
    expect(await press('uid_a')).toMatchObject({ idToken: 'token_uid_a' });
    expect(google.popups).toHaveLength(3);
  });

  it('still compares with the verified account after a cancel behind the code', async () => {
    expect(await press('uid_b', { cancelAfterCode: true })).toEqual({
      error: 'cancelled'
    });
    expect(google.user.uid).toBe('uid_b');
    expect((await press('uid_b')).error).toContain('不同');
    expect(await press('uid_a')).toMatchObject({ idToken: 'token_uid_a' });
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
