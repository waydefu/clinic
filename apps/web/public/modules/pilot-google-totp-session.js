// CAL-PILOT Google＋TOTP session exchange (T1-AUTH-01 follow-on).
//
// Enrollment and second-factor sign-in are intentionally different.
// `factors.enroll()` persists a TOTP factor on the Identity Platform
// account; it does not prove `firebase.sign_in_second_factor === 'totp'`
// on the ID token. Server session creation remains the authority and, while
// `client-config` says `loginSecondFactor: 'firebase'` (or, from an older API,
// says nothing), still requires that claim. This module therefore:
//
// 1. after a successful first-time enroll, signs Firebase Auth out and
//    asks for an explicit fresh Google login plus TOTP challenge;
// 2. exchanges `POST /calendar-session` only when a Firebase user already
//    has an enrolled factor (MFA resolve or a restored session);
// 3. on `AUTHENTICATION_REQUIRED` from that exchange, signs out the
//    stale first-factor IndexedDB user so the next click can raise MFA.
//
// With `loginSecondFactor: 'none'` (STAFF-STEP-UP-2026-12-17) signing in is
// Google alone: nobody is enrolled, and an account that still carries the old
// factor is asked for its code because Firebase itself insists on it.
//
// Firebase objects are injected so unit tests do not need a real Auth
// backend, DOM, or ID token.

export const CALENDAR_PILOT_AUTH_OUTCOME = Object.freeze({
  AUTHENTICATED: 'authenticated',
  NEEDS_REAUTHENTICATION: 'needs_reauthentication',
  NOT_AUTHENTICATED: 'not_authenticated'
});

export const TOTP_ENROLLMENT_REAUTH_MESSAGE =
  '驗證器設定好了。請再用 Google 帳號登入一次，並輸入驗證器上的 6 位數字。';

export const STALE_FIRST_FACTOR_REAUTH_MESSAGE =
  '上次登入還差驗證碼這一步。請再用 Google 帳號登入，並輸入驗證器上的 6 位數字。';

// 驗證碼已經通過才走到這句；同一個 401 也有別的原因，所以只說「可能」。
export const SIGN_IN_REFUSED_MESSAGE =
  '還是無法登入，這個 Google 帳號可能沒有工作臺的使用權限。請改用其他帳號登入，或請主管確認。';

export const SESSION_EXPIRED_MESSAGE = '登入已經過期，請再登入一次。';

// 和 src/reauth-totp-dialog.js 的輸錯驗證碼訊息相同。
const WRONG_TOTP_CODE_MESSAGE =
  '驗證碼不正確或已過期，請輸入驗證器上最新的 6 位數字。';

// calPilotSteps：日曆審核的步驟單走到第幾步（modules/calendar-steps.js），登出一起清掉。
export const CALENDAR_PILOT_CLIENT_AUTH_KEYS = Object.freeze([
  'calPilotCsrf',
  'calPilotRole',
  'calPilotSteps'
]);

export const CALENDAR_PILOT_LOGOUT_GUARD_KEY = 'calPilotOut';

// 填到一半的內容因為逾時、停用或別處登出而清掉（session-hold.js）：開機停在登入畫面，等人
// 按登入。只寫 '1'，按了登入鈕才移除。
export const CALENDAR_PILOT_ASK_SIGN_IN_KEY = 'calPilotAsk';

let calendarPilotLogoutInFlight;
import {
  calendarPilotAuthenticationGeneration,
  calendarPilotVerifiedActor,
  subscribeCalendarPilotClientAuthority,
  invalidateCalendarPilotAuthority,
  approveCalendarPilotAuthority
} from './calendar-pilot-authority.js';
export {
  calendarPilotAuthenticationGeneration,
  calendarPilotVerifiedActor,
  subscribeCalendarPilotClientAuthority
};

/**
 * Connect a user-gesture request in the workbench to the Firebase client.
 * `getFreshIdToken` is called in the request event's synchronous dispatch
 * stack so Firebase can open its Google popup before the browser clears user
 * activation. A cancelled or late response is discarded by request ID.
 */
export function registerCalendarPilotReauthenticationBridge({
  target = globalThis.window,
  getFreshIdToken
}) {
  if (target === undefined || typeof getFreshIdToken !== 'function')
    throw new TypeError(
      'A reauthentication target and token provider are required.'
    );

  const activeRequests = new Set();
  const dispatchResult = (detail) => {
    target.dispatchEvent(
      new CustomEvent('beauessence:reauth-result', { detail })
    );
  };
  const onRequest = (event) => {
    const requestId = event.detail?.requestId;
    if (
      typeof requestId !== 'string' ||
      requestId === '' ||
      activeRequests.has(requestId)
    )
      return;
    activeRequests.add(requestId);

    let pendingToken;
    try {
      pendingToken = getFreshIdToken();
    } catch {
      activeRequests.delete(requestId);
      dispatchResult({ requestId, error: '重新登入未完成' });
      return;
    }
    Promise.resolve(pendingToken).then(
      (idToken) => {
        if (!activeRequests.delete(requestId)) return;
        if (typeof idToken !== 'string' || idToken === '') {
          dispatchResult({ requestId, error: '重新登入未完成' });
          return;
        }
        dispatchResult({ requestId, idToken });
      },
      (failure) => {
        if (!activeRequests.delete(requestId)) return;
        // 只放行明確標成給使用者看的中文；其他原文一律換成固定文字。
        const userMessage = failure?.userMessage;
        dispatchResult({
          requestId,
          error:
            typeof userMessage === 'string' && userMessage !== ''
              ? userMessage
              : '重新登入未完成'
        });
      }
    );
  };
  const onCancel = (event) => {
    const requestId = event.detail?.requestId;
    if (typeof requestId === 'string') activeRequests.delete(requestId);
  };

  target.addEventListener('beauessence:reauth-request', onRequest);
  target.addEventListener('beauessence:reauth-cancel', onCancel);
  return () => {
    activeRequests.clear();
    target.removeEventListener('beauessence:reauth-request', onRequest);
    target.removeEventListener('beauessence:reauth-cancel', onCancel);
  };
}

export function isCalendarPilotSessionAuthenticationRequired(error) {
  return (
    error !== null &&
    typeof error === 'object' &&
    error.code === 'AUTHENTICATION_REQUIRED'
  );
}

export function clearCalendarPilotClientAuthState(storage) {
  storage.removeItem('internalTestIdToken');
  for (const key of CALENDAR_PILOT_CLIENT_AUTH_KEYS) storage.removeItem(key);
  invalidateCalendarPilotAuthority();
}

/**
 * 伺服器收下新的登入了。這之前送出去、還沒回來的請求都不是用它送的（開機時的第一次讀取，
 * 或上一次登入），晚到的 401 不能算在它上面。
 */
export function startCalendarPilotClientSession(storage, { role, csrfToken }) {
  invalidateCalendarPilotAuthority();
  if (role === 'manager' || role === 'front_desk' || role === 'system_admin')
    storage.setItem('calPilotRole', role);
  storage.setItem('calPilotCsrf', csrfToken);
}

export function beginCalendarPilotLogout(storage) {
  storage.setItem(CALENDAR_PILOT_LOGOUT_GUARD_KEY, '1');
  invalidateCalendarPilotAuthority();
}

export function endCalendarPilotLogout(storage) {
  storage.removeItem(CALENDAR_PILOT_LOGOUT_GUARD_KEY);
}

export function isCalendarPilotLogoutInProgress(storage) {
  return storage.getItem(CALENDAR_PILOT_LOGOUT_GUARD_KEY) === '1';
}

export function shouldHydrateCalendarPilotWorkbench(storage) {
  return (
    calendarPilotVerifiedActor() !== undefined &&
    calendarPilotVerifiedActor().csrfToken ===
      storage?.getItem('calPilotCsrf') &&
    !isCalendarPilotLogoutInProgress(storage)
  );
}

export async function verifyCalendarPilotClientSession(
  actorId,
  {
    storage = globalThis.sessionStorage,
    fetchImpl = globalThis.fetch.bind(globalThis),
    publish = true
  } = {}
) {
  const generation = calendarPilotAuthenticationGeneration();
  const csrf = storage.getItem('calPilotCsrf');
  const role = storage.getItem('calPilotRole');
  try {
    if (!csrf || isCalendarPilotLogoutInProgress(storage))
      throw new Error('Missing session.');
    // 斷線、5xx 或 429 只是「現在確認不了」，不是「沒登入」：不清登入狀態，丟出
    // 開機流程認得的可重試錯誤（web-workbench-3-4）。
    const response = await fetchImpl('/v1/calendar-session/me', {
      credentials: 'same-origin',
      headers: { Accept: 'application/json', 'X-CSRF-Token': csrf }
    }).catch((cause) => {
      throw Object.assign(
        new Error('網路連線中斷，請確認網路後再試一次。', { cause }),
        { code: 'NETWORK_ERROR', transient: true }
      );
    });
    if (response.status >= 500 || response.status === 429)
      throw Object.assign(new Error('服務暫時無法使用，請稍後再試。'), {
        status: response.status,
        transient: true
      });
    const principal = await response.json();
    if (
      !response.ok ||
      generation !== calendarPilotAuthenticationGeneration() ||
      isCalendarPilotLogoutInProgress(storage) ||
      storage.getItem('calPilotCsrf') !== csrf ||
      storage.getItem('calPilotRole') !== role ||
      (actorId !== undefined && principal.actorId !== actorId) ||
      principal.actorRole !== role ||
      typeof principal.actorId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(principal.actorId)
    ) {
      throw new Error('Session not verified.');
    }
    const { actorId: id, actorRole } = principal;
    // 確認過但還不公布：接著就要重新載入，不先畫出工作臺。
    if (!publish) return { actorId: id, actorRole };
    approveCalendarPilotAuthority({ actorId: id, actorRole, csrfToken: csrf });
    return calendarPilotVerifiedActor();
  } catch (error) {
    // 只有同一輪登入、沒有登出中，暫時性失敗才保留狀態往外丟；否則照舊視為未驗證。
    if (
      error?.transient === true &&
      generation === calendarPilotAuthenticationGeneration() &&
      !isCalendarPilotLogoutInProgress(storage)
    )
      throw error;
    if (generation === calendarPilotAuthenticationGeneration())
      clearCalendarPilotClientAuthState(storage);
    return undefined;
  }
}

export async function abandonFirebaseClientSession(ports) {
  try {
    await ports.signOut();
  } finally {
    clearCalendarPilotClientAuthState(ports.storage);
  }
}

export const CALENDAR_PILOT_LOGOUT_INCOMPLETE_TEXT =
  '登出還沒完成，請按重試登出；完成前請留在這台電腦。手機遺失或離職，請通知主管，主管會請維護者停用帳號。';

function calendarPilotLogoutIncomplete(cause, evidence) {
  const error = new Error(CALENDAR_PILOT_LOGOUT_INCOMPLETE_TEXT, { cause });
  error.code = 'CALENDAR_PILOT_LOGOUT_INCOMPLETE';
  error.calendarPilotLogout = evidence;
  return error;
}

async function runCalendarPilotLogoutTeardown(ports) {
  beginCalendarPilotLogout(ports.storage);
  clearCalendarPilotClientAuthState(ports.storage);
  let serverTerminated = false;
  let serverError;
  try {
    await ports.deleteServerSession();
    serverTerminated = true;
  } catch (error) {
    serverError = error;
  }

  let firebaseSignedOut = false;
  let firebaseError;
  try {
    await ports.signOut();
    firebaseSignedOut = true;
  } catch (error) {
    firebaseError = error;
  }

  const evidence = Object.freeze({
    serverTerminated,
    firebaseSignedOut,
    clientStateCleared: CALENDAR_PILOT_CLIENT_AUTH_KEYS.every(
      (key) => ports.storage.getItem(key) == null
    )
  });
  if (
    evidence.serverTerminated &&
    evidence.firebaseSignedOut &&
    evidence.clientStateCleared
  ) {
    endCalendarPilotLogout(ports.storage);
    return evidence;
  }
  throw calendarPilotLogoutIncomplete(serverError ?? firebaseError, evidence);
}

export function teardownCalendarPilotSessions(ports) {
  if (calendarPilotLogoutInFlight !== undefined)
    return calendarPilotLogoutInFlight;
  calendarPilotLogoutInFlight = runCalendarPilotLogoutTeardown(ports).finally(
    () => {
      calendarPilotLogoutInFlight = undefined;
    }
  );
  return calendarPilotLogoutInFlight;
}

export async function deleteCalendarPilotServerSession(ports, csrfToken) {
  const storage = ports.storage ?? globalThis.sessionStorage;
  const fetchImpl = ports.fetch ?? globalThis.fetch.bind(globalThis);
  const csrf =
    csrfToken === undefined ? storage.getItem('calPilotCsrf') : csrfToken;
  const headers = { Accept: 'application/json' };
  if (typeof csrf === 'string' && csrf !== '') headers['X-CSRF-Token'] = csrf;
  const response = await fetchImpl('/v1/calendar-session', {
    method: 'DELETE',
    credentials: 'same-origin',
    headers
  });
  if (response.ok === true) return;
  const body = await response.json().catch(() => ({}));
  const error = new Error(body?.error?.message ?? '登出沒有完成，請再試一次。');
  error.code = body?.error?.code ?? 'REQUEST_FAILED';
  throw error;
}

export async function signOutCalendarPilotFirebaseFromClient(ports) {
  const module = await ports.importClient();
  if (typeof module.signOutCalendarPilotFirebase !== 'function') {
    const error = new Error('Google 帳號還沒有登出，請再試一次。');
    error.code = 'CALENDAR_PILOT_SIGNOUT_UNAVAILABLE';
    throw error;
  }
  await module.signOutCalendarPilotFirebase();
}

export async function runWorkbenchCalendarPilotLogout(ports) {
  // Retain only this request's header before teardown clears browser authority.
  const csrf = (ports.storage ?? globalThis.sessionStorage).getItem(
    'calPilotCsrf'
  );
  try {
    await teardownCalendarPilotSessions({
      deleteServerSession: () => deleteCalendarPilotServerSession(ports, csrf),
      signOut: () => signOutCalendarPilotFirebaseFromClient(ports),
      storage: ports.storage ?? globalThis.sessionStorage
    });
  } catch (error) {
    try {
      await ports.post('/workspace/logout');
    } catch {
      // Local chrome lock is best-effort after calendar teardown failure.
    }
    ports.render();
    throw error;
  }
  // 伺服器工作階段已結束，本機登出之後的線上重讀會因此 401；那不能擋住呼叫端
  // 重新載入回到登入畫面，否則畫面停在既無工作臺也無登入的空白（F-1201-09）。
  await ports.post('/workspace/logout').catch(() => undefined);
}

/**
 * ports: {
 *   getRedirectResult(): Promise<{ user } | null>
 *   getMultiFactorResolver(error)
 *   totp: {
 *     FACTOR_ID: string
 *     generateSecret(session)
 *     assertionForEnrollment(secret, code)
 *     assertionForSignIn(factorUid, code)
 *   }
 *   multiFactor(user): {
 *     enrolledFactors: ReadonlyArray<unknown>
 *     getSession(): Promise<unknown>
 *     enroll(assertion, displayName): Promise<void>
 *   }
 *   signOut(): Promise<void>
 *   resolveBootUser({ redirectResult }): Promise<user | null>
 *   promptTotp({ enrollmentKey, error }?): Promise<string>
 *   getIdToken(user, forceRefresh: boolean): Promise<string>
 *   createCalendarSession(idToken): Promise<{ csrfToken: string, role?: string }>
 *   storage: { setItem(name, value): void, removeItem(name): void }
 *   loginSecondFactor?: 'firebase' | 'none'  // 伺服器 client-config 的值；沒有就是 firebase
 * }
 */
export async function completeGoogleSignIn(ports) {
  const googleOnly = ports.loginSecondFactor === 'none';
  let redirectResult;
  let passedSecondFactor = false;
  try {
    redirectResult = await ports.getRedirectResult();
  } catch (error) {
    if (error?.code !== 'auth/multi-factor-auth-required') throw error;
    const resolver = ports.getMultiFactorResolver(error);
    const factor = resolver.hints.find(
      (hint) => hint.factorId === ports.totp.FACTOR_ID
    );
    if (factor === undefined)
      throw new Error('這個帳號的手機驗證器設定有問題，請找主管處理。', {
        cause: error
      });
    // 輸錯驗證碼時沿用同一個 resolver 再問，最多三次，不必整個重新登入。
    let retry = [];
    for (let attempt = 1; ; attempt += 1) {
      try {
        redirectResult = await resolver.resolveSignIn(
          ports.totp.assertionForSignIn(
            factor.uid,
            await ports.promptTotp(...retry)
          )
        );
        passedSecondFactor = true;
        break;
      } catch (failure) {
        if (failure?.code !== 'auth/invalid-verification-code' || attempt > 2)
          throw failure;
        retry = [{ error: WRONG_TOTP_CODE_MESSAGE }];
      }
    }
  }

  const user = await ports.resolveBootUser({ redirectResult });
  if (user === null)
    return { outcome: CALENDAR_PILOT_AUTH_OUTCOME.NOT_AUTHENTICATED };

  const factors = ports.multiFactor(user);
  if (!googleOnly && factors.enrolledFactors.length === 0) {
    const secret = await ports.totp.generateSecret(await factors.getSession());
    const code = await ports.promptTotp({ enrollmentKey: secret.secretKey });
    try {
      await factors.enroll(
        ports.totp.assertionForEnrollment(secret, code),
        'CAL-PILOT 驗證器'
      );
    } catch (error) {
      throw Object.assign(error, { totpEnrollment: true });
    }
    await abandonFirebaseClientSession(ports);
    return {
      outcome: CALENDAR_PILOT_AUTH_OUTCOME.NEEDS_REAUTHENTICATION,
      message: TOTP_ENROLLMENT_REAUTH_MESSAGE
    };
  }

  const idToken = await ports.getIdToken(user, true);
  let session;
  try {
    session = await ports.createCalendarSession(idToken);
  } catch (error) {
    if (!isCalendarPilotSessionAuthenticationRequired(error)) throw error;
    await abandonFirebaseClientSession(ports);
    // 只用 Google 登入時沒有「還差驗證碼」：剛選完帳號就被拒是這個帳號進不來，
    // 瀏覽器自己留著的舊登入被拒是過期了。
    const refused =
      passedSecondFactor || (googleOnly && Boolean(redirectResult?.user));
    return {
      outcome: CALENDAR_PILOT_AUTH_OUTCOME.NEEDS_REAUTHENTICATION,
      message: refused
        ? SIGN_IN_REFUSED_MESSAGE
        : googleOnly
          ? SESSION_EXPIRED_MESSAGE
          : STALE_FIRST_FACTOR_REAUTH_MESSAGE
    };
  }

  startCalendarPilotClientSession(ports.storage, session);
  return {
    outcome: CALENDAR_PILOT_AUTH_OUTCOME.AUTHENTICATED,
    csrfToken: session.csrfToken,
    role: session.role
  };
}
