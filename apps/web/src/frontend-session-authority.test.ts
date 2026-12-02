import { afterEach, describe, expect, it, vi } from 'vitest';
import { OPERATIONAL_ROLES } from '@beauessence/domain';
import {
  CALENDAR_PILOT_AUTH_OUTCOME,
  beginCalendarPilotLogout,
  clearCalendarPilotClientAuthState,
  verifyCalendarPilotClientSession
} from '../public/modules/pilot-google-totp-session.js';
import { bootCalendarPilot } from './calendar-pilot-boot.js';

const actorId = 'synthetic_actor_001';
const actorRole = OPERATIONAL_ROLES[0];

type ResponseStub = {
  ok: boolean;
  status?: number;
  json: () => Promise<object>;
};

function harness(response: ResponseStub | Error) {
  const values: Record<string, string> = {
    calPilotCsrf: 'synthetic_csrf',
    calPilotRole: actorRole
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
  const handoff = vi.fn(() => Promise.resolve());
  const render = vi.fn(() => Promise.resolve());
  const fetch = vi.fn((url: string) => {
    if (url.endsWith('/client-config'))
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    if (response instanceof Error) return Promise.reject(response);
    return Promise.resolve(response);
  });
  const showLogin = vi.fn();
  const showLoadError = vi.fn();
  const classList = { add: vi.fn(), remove: vi.fn() };
  const window = new EventTarget();
  vi.stubGlobal('location', {
    pathname: '/staff',
    search: '',
    reload: vi.fn()
  });
  vi.stubGlobal('sessionStorage', storage);
  vi.stubGlobal('window', window);
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('document', { documentElement: { classList } });
  // The owning boot module; Firebase SDK and DOM effects are injected.
  const boot = () =>
    bootCalendarPilot({
      initializeAuth: () => ({ currentUser: { uid: actorId } }),
      mountRoot: vi.fn(),
      setCsrfToken: vi.fn(),
      registerReauthBridge: vi.fn(),
      bootStatusView: vi.fn(),
      showLogin,
      showLoadError,
      renderApplication: render,
      handoffToStaffWorkbench: handoff,
      awaitFirstAuthState: () => Promise.resolve(null),
      completeGoogleSignIn: () =>
        Promise.resolve({
          outcome: CALENDAR_PILOT_AUTH_OUTCOME.NOT_AUTHENTICATED
        })
    });
  return { boot, storage, fetch, handoff, render, showLogin, showLoadError };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Calendar boot requires authoritative server identity', () => {
  it('verified matching staff session reaches the existing workbench handoff', async () => {
    const run = harness({
      ok: true,
      json: () =>
        Promise.resolve({ actorId, actorRole, csrfToken: 'synthetic_csrf' })
    });
    await run.boot();
    expect(run.fetch).toHaveBeenCalledWith(
      '/v1/calendar-session/me',
      expect.objectContaining({ credentials: 'same-origin' })
    );
    expect(run.handoff).toHaveBeenCalledOnce();
  });

  it.each<[string, ResponseStub | Error]>([
    [
      'server denial',
      { ok: false, status: 401, json: () => Promise.resolve({}) }
    ],
    [
      'server forbidden',
      { ok: false, status: 403, json: () => Promise.resolve({}) }
    ],
    ['missing identity', { ok: true, json: () => Promise.resolve({}) }],
    [
      'wrong UID',
      {
        ok: true,
        json: () =>
          Promise.resolve({
            actorId: 'synthetic_other_actor',
            actorRole,
            csrfToken: 'synthetic_csrf'
          })
      }
    ],
    [
      'wrong role cache',
      {
        ok: true,
        json: () =>
          Promise.resolve({
            actorId,
            actorRole: OPERATIONAL_ROLES[1],
            csrfToken: 'synthetic_csrf'
          })
      }
    ]
  ])(
    '%s never hands cached identity to workbench',
    async (_label, response) => {
      const run = harness(response);
      await run.boot();
      expect(run.handoff).not.toHaveBeenCalled();
      expect(run.storage.getItem('calPilotCsrf')).toBeNull();
      expect(run.storage.getItem('calPilotRole')).toBeNull();
      expect(run.showLogin).toHaveBeenCalledOnce();
    }
  );

  // web-workbench-3-4: a dropped network is not a sign-out. Identity is still
  // unverified, so nothing is handed off, but the cached session survives.
  it('network failure never hands cached identity to workbench and keeps the session', async () => {
    const run = harness(new TypeError('Failed to fetch'));
    await run.boot();
    expect(run.handoff).not.toHaveBeenCalled();
    expect(run.showLogin).not.toHaveBeenCalled();
    expect(run.showLoadError).toHaveBeenCalledOnce();
    expect(run.storage.getItem('calPilotCsrf')).toBe('synthetic_csrf');
    expect(run.storage.getItem('calPilotRole')).toBe(actorRole);
  });

  it('logout while a session-related fetch is pending prevents late handoff', async () => {
    const run = harness({ ok: false, json: () => Promise.resolve({}) });
    let finish!: (response: ResponseStub) => void;
    run.fetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const pending = run.boot();
    beginCalendarPilotLogout(run.storage);
    clearCalendarPilotClientAuthState(run.storage);
    finish({ ok: true, json: () => Promise.resolve({}) });
    await pending;
    expect(run.handoff).not.toHaveBeenCalled();
    expect(run.render).not.toHaveBeenCalled();
    expect(run.storage.getItem('calPilotCsrf')).toBeNull();
  });
  it('late denied verification cannot clear a newer server-bound principal', async () => {
    const run = harness({
      ok: true,
      json: () => Promise.resolve({ actorId, actorRole })
    });
    let finish!: (response: ResponseStub) => void;
    const oldRequest = verifyCalendarPilotClientSession(actorId, {
      storage: run.storage,
      fetchImpl: () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    });
    clearCalendarPilotClientAuthState(run.storage);
    run.storage.setItem('calPilotCsrf', 'opaque_new_csrf');
    run.storage.setItem('calPilotRole', actorRole);
    await verifyCalendarPilotClientSession(actorId, {
      storage: run.storage,
      fetchImpl: () =>
        Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ actorId, actorRole })
        })
    });
    finish({ ok: false, json: () => Promise.resolve({}) });
    await oldRequest;
    expect(run.storage.getItem('calPilotCsrf')).toBe('opaque_new_csrf');
  });
  it('server cookie authority survives absence of an SDK IndexedDB cache', async () => {
    const run = harness({
      ok: true,
      json: () => Promise.resolve({ actorId, actorRole })
    });
    const principal = await verifyCalendarPilotClientSession(undefined, {
      storage: run.storage,
      fetchImpl: () =>
        Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ actorId, actorRole })
        })
    });
    expect(principal).toMatchObject({ actorId, actorRole });
  });
  it('a known client UID mismatch is denied rather than rebound', async () => {
    const run = harness({
      ok: true,
      json: () => Promise.resolve({ actorId, actorRole })
    });
    await expect(
      verifyCalendarPilotClientSession('opaque_different_uid', {
        storage: run.storage,
        fetchImpl: () =>
          Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ actorId, actorRole })
          })
      })
    ).resolves.toBeUndefined();
    expect(run.storage.getItem('calPilotCsrf')).toBeNull();
  });
});
