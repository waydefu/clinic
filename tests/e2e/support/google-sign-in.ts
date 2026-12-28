import type { Page, Route } from '@playwright/test';

import { suppressDailyNotice } from './workbench';

// 線上工作臺的登入，Google 與伺服器那一端都是合成的：網頁用的是真的登入元件（Firebase），
// 只有它連出去的網址、Google 視窗與登入 API 在這裡回答。先呼叫 followup.ts 的 serve，再呼叫
// 這一支。

export const ACTOR = 'opaque_resume_manager';
const base64Url = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString('base64url');
function idTokenFor(uid: string): string {
  const now = Math.floor(Date.now() / 1000);
  return [
    { alg: 'none' },
    { sub: uid, user_id: uid, auth_time: now, iat: now, exp: now + 3_600 },
    'synthetic'
  ]
    .map(base64Url)
    .join('.');
}

type Google = {
  handler?: (event: unknown) => void;
  blocked: boolean;
  windows: { url: string; active: boolean; closed: boolean }[];
};

export type SignIn = {
  /** 登入有沒有過期：過期後，看得到客人資料的請求都回 401。 */
  expired: boolean;
  /** Google 視窗裡選的帳號。 */
  picked: string;
  /** 伺服器現在認得的角色。 */
  role: string;
  /** 換新憑證時的失敗：Firebase 的錯誤代碼，或 'offline'。 */
  refreshFails?: string;
  refreshStatus: number;
  /** 送到伺服器的登入。 */
  sessions: string[];
};

export async function serveSignIn(page: Page): Promise<SignIn> {
  const signIn: SignIn = {
    expired: false,
    picked: ACTOR,
    role: 'manager',
    refreshStatus: 400,
    sessions: []
  };
  let csrf = 'csrf_first';
  await suppressDailyNotice(page);

  await page.route(
    (url) => url.protocol === 'https:',
    (route) => {
      const { hostname, pathname } = new URL(route.request().url());
      const headers = {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': '*'
      };
      const json = (body: unknown, status = 200) =>
        route.fulfill({ status, headers, json: body });
      if (hostname === 'securetoken.googleapis.com') {
        if (signIn.refreshFails === 'offline') return route.abort();
        if (signIn.refreshFails !== undefined)
          return json(
            {
              error: {
                code: signIn.refreshStatus,
                message: signIn.refreshFails
              }
            },
            signIn.refreshStatus
          );
        const token = idTokenFor(ACTOR);
        return json({
          access_token: token,
          id_token: token,
          refresh_token: 'synthetic-refresh',
          expires_in: '3600',
          user_id: ACTOR
        });
      }
      if (pathname.endsWith('/accounts:lookup'))
        return json({ users: [{ localId: ACTOR, providerUserInfo: [] }] });
      if (pathname.endsWith('/accounts:signInWithIdp'))
        return json({
          localId: signIn.picked,
          idToken: idTokenFor(signIn.picked),
          refreshToken: 'synthetic-refresh',
          expiresIn: '3600',
          providerId: 'google.com'
        });
      if (pathname.endsWith('/projects'))
        return json({ authorizedDomains: ['127.0.0.1'] });
      // 整頁轉到 Google 登入：選好帳號就轉回來。
      if (pathname === '/__/auth/handler')
        return route.fulfill({
          contentType: 'text/html',
          body: '<script>location.replace(new URL(location.href).searchParams.get("redirectUrl"))</script>'
        });
      return route.abort();
    }
  );

  await page.route('**/v1/**', (route: Route) => {
    const request = route.request();
    const { pathname: path, protocol } = new URL(request.url());
    // Firebase 的網址裡也有 /v1/，交給上面那一段。
    if (protocol === 'https:') return route.fallback();
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, json: body });
    const denied = () =>
      json({ error: { code: 'AUTHENTICATION_REQUIRED' } }, 401);
    if (path === '/v1/calendar-session/client-config')
      return json({
        apiKey: 'test-api-key',
        authDomain: 'example.invalid',
        projectId: 'test-project',
        appId: 'test-app-id',
        loginSecondFactor: 'none'
      });
    if (path === '/v1/calendar-session' && request.method() === 'POST') {
      signIn.sessions.push(request.postDataJSON().idToken as string);
      signIn.expired = false;
      csrf = `csrf_${signIn.sessions.length}`;
      return json({ csrfToken: csrf, role: signIn.role });
    }
    if (path === '/v1/calendar-session/me')
      return signIn.expired || request.headers()['x-csrf-token'] !== csrf
        ? denied()
        : json({ actorId: ACTOR, actorRole: signIn.role });
    // 時段與營業時間是公開的，登入過期也讀得到。
    if (signIn.expired && !/^\/v1\/(slots|schedule)$/.test(path))
      return denied();
    return route.fallback();
  });

  await page.addInitScript(
    ([uid, token]) => {
      if (sessionStorage.getItem('e2eSeeded') === null) {
        sessionStorage.setItem('e2eSeeded', '1');
        sessionStorage.setItem('calPilotCsrf', 'csrf_first');
        sessionStorage.setItem('calPilotRole', 'manager');
        localStorage.setItem(
          'firebase:authUser:test-api-key:calendar-pilot',
          JSON.stringify({
            uid,
            emailVerified: true,
            isAnonymous: false,
            providerData: [],
            stsTokenManager: {
              refreshToken: 'synthetic-refresh',
              accessToken: token,
              expirationTime: Date.now() + 3_600_000
            }
          })
        );
      }
      // 剛從 Google 整頁轉回來。
      const returning = Object.keys(sessionStorage).some((key) =>
        key.startsWith('firebase:pendingRedirect')
      );
      // Google 視窗與它傳話用的框架。
      const google: Google = { blocked: false, windows: [] };
      const frame = {
        restyle: () => Promise.resolve(),
        ping: (done: () => void) => {
          done();
          return Promise.resolve();
        },
        register: (_type: string, handler: (event: unknown) => void) => {
          google.handler = handler;
          if (returning)
            handler({
              type: 'authEvent',
              authEvent: {
                type: 'signInViaRedirect',
                eventId: null,
                urlResponse: 'https://example.invalid/__/auth/handler',
                sessionId: 'synthetic-session',
                postBody: null,
                tenantId: null,
                error: null
              }
            });
        },
        send: (_type: string, _body: unknown, reply: (r: unknown) => void) => {
          try {
            reply([{ webStorageSupport: true }]);
          } catch {
            // 登入元件回完一定會再丟一次錯，真的框架會吞掉。
          }
        }
      };
      Object.assign(window, {
        google,
        gapi: {
          iframes: {
            Iframe: class {},
            CROSS_ORIGIN_IFRAMES_FILTER: {},
            getContext: () => ({
              open: (_options: unknown, ready: (f: typeof frame) => unknown) =>
                ready(frame)
            })
          }
        },
        open: (url: string) => {
          if (google.blocked) return null;
          const opened = {
            url,
            // 瀏覽器只在點擊的當下准許開視窗。
            active: navigator.userActivation.isActive,
            closed: false,
            focus() {},
            close() {
              opened.closed = true;
            }
          };
          google.windows.push(opened);
          return opened;
        }
      });
    },
    [ACTOR, idTokenFor(ACTOR)] as const
  );
  return signIn;
}

const inPage = (page: Page, run: (google: Google) => unknown) =>
  page.evaluate(
    `(${run.toString()})(window.google)` // 函式只用到傳進去的 google。
  );

/** 有幾個 Google 視窗開過；都要是在點擊的當下開的。 */
export const googleWindows = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { google: Google }).google.windows.map(
      ({ active, closed }) => ({ active, closed })
    )
  );
export const blockGoogleWindow = (page: Page) =>
  inPage(page, (google) => {
    google.blocked = true;
  });
/** 員工自己關掉 Google 視窗。 */
export const closeGoogleWindow = (page: Page) =>
  inPage(page, (google) => {
    google.windows.at(-1)!.closed = true;
  });
/** 在 Google 視窗裡選好帳號（signIn.picked）。 */
export const finishGoogle = (page: Page) =>
  inPage(page, (google) => {
    const url = new URL(google.windows.at(-1)!.url);
    google.handler!({
      type: 'authEvent',
      authEvent: {
        type: url.searchParams.get('authType'),
        eventId: url.searchParams.get('eventId'),
        urlResponse: 'https://example.invalid/__/auth/handler',
        sessionId: 'synthetic-session',
        postBody: null,
        tenantId: null,
        error: null
      }
    });
  });

/** 同一個瀏覽器的別的分頁登出了：這台電腦存著的 Google 登入不見。 */
export const signOutElsewhere = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open('firebaseLocalStorageDb');
        request.onerror = () => reject(new Error(String(request.error)));
        request.onsuccess = () => {
          const change = request.result.transaction(
            'firebaseLocalStorage',
            'readwrite'
          );
          change.objectStore('firebaseLocalStorage').clear();
          change.oncomplete = () => {
            request.result.close();
            resolve();
          };
        };
      })
  );

/** 沒有重新載入就換了一次登入：和另一個分頁登出、換人登入一樣。 */
export const swapSignIn = (page: Page) =>
  page.evaluate(async () => {
    const url = performance
      .getEntriesByType('resource')
      .find(({ name }) => /calendar-pilot-authority/.test(name))!.name;
    const authority = await import(url);
    const { actorRole, csrfToken } = authority.calendarPilotVerifiedActor();
    authority.invalidateCalendarPilotAuthority();
    authority.approveCalendarPilotAuthority({
      actorId: 'opaque_other_staff',
      actorRole,
      csrfToken
    });
  });
