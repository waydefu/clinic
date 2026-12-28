import {
  CALENDAR_PILOT_ASK_SIGN_IN_KEY,
  CALENDAR_PILOT_AUTH_OUTCOME,
  SESSION_EXPIRED_MESSAGE,
  clearCalendarPilotClientAuthState,
  calendarPilotAuthenticationGeneration,
  verifyCalendarPilotClientSession,
  isCalendarPilotLogoutInProgress
} from '../public/modules/pilot-google-totp-session.js';

/** 網址是日曆審核頁：登入卡與讀取失敗也用它，只有這個入口才寫日曆、給返回工作臺。 */
export function wantsCalendarPilotOverlay() {
  return new URLSearchParams(location.search).get('calendarPilot') === '1';
}

const CLOSED_WINDOW_MESSAGE =
  'Google 視窗關掉了，還沒有登入。要繼續請再按一次登入。';

const SIGN_IN_ERROR_MESSAGES = Object.freeze({
  'auth/invalid-verification-code':
    '驗證碼不對，或已經過期。請再登入一次，輸入驗證器上最新的 6 位數字。',
  'auth/code-expired':
    '驗證碼過期了。請再登入一次，輸入驗證器上最新的 6 位數字。',
  'auth/too-many-requests': '試太多次了，請等幾分鐘再登入。',
  'auth/totp-challenge-timeout': '等太久了，請再登入一次。',
  'auth/network-request-failed': '網路斷了。請確認網路，再登入一次。',
  'auth/user-disabled': '這個帳號已經停用，請找主管。',
  'auth/popup-closed-by-user': CLOSED_WINDOW_MESSAGE,
  'auth/redirect-cancelled-by-user': CLOSED_WINDOW_MESSAGE,
  'auth/user-cancelled': CLOSED_WINDOW_MESSAGE
});

const SETUP_CODE_ERRORS = [
  'auth/invalid-verification-code',
  'auth/code-expired'
];

/**
 * 登入卡只顯示中文。試點與 API 的訊息本來就是中文；Firebase SDK 與瀏覽器的英文
 * 原文（例如 `Firebase: Error (auth/...)`、`Failed to fetch`）一律換成固定文字。
 */
export function signInErrorMessage(error) {
  if (error?.totpEnrollment !== true) return causeMessage(error);
  // 第一次設定沒成功：下次會拿到新金鑰，驗證器裡的舊項目要先刪掉。
  return SETUP_CODE_ERRORS.includes(error.code)
    ? '驗證器沒有設定成功，因為驗證碼不對或已經過期。請先刪掉驗證器裡原本的「一森渼」，再登入一次，加入畫面上的新金鑰。'
    : `${causeMessage(error)}如果畫面出現新的金鑰，請先刪掉驗證器裡原本的「一森渼」，再加入新的。`;
}

function causeMessage(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (Object.hasOwn(SIGN_IN_ERROR_MESSAGES, code))
    return SIGN_IN_ERROR_MESSAGES[code];
  const message = typeof error?.message === 'string' ? error.message : '';
  if (!code.startsWith('auth/') && /[\u4e00-\u9fff]/.test(message))
    return message;
  return '沒有登入成功，請再試一次；一直不行請找主管。';
}

/** 驗證器 App 顯示「123 456」；去掉空白後必須剛好 6 位數字，否則回傳 undefined。 */
export function normalizeTotpCode(value) {
  const code = String(value ?? '').replace(/\s+/g, '');
  return /^[0-9]{6}$/.test(code) ? code : undefined;
}

/** 伺服器接受 10 分鐘內的重新登入；留 2 分鐘餘裕（F-W12-32）。 */
export const REAUTH_REUSE_MS = 8 * 60_000;

/** 同一帳號 8 分鐘內沿用同一次重新登入的憑證。只存記憶體，不寫任何 storage。 */
export function createReauthReuse(now = Date.now) {
  let last;
  return {
    get: (uid) =>
      last !== undefined &&
      last.uid === uid &&
      now() - last.at < REAUTH_REUSE_MS
        ? last.token
        : undefined,
    save(uid, token) {
      last = { uid, token, at: now() };
    },
    clear() {
      last = undefined;
    }
  };
}

export const reauthCancelled = () =>
  Object.assign(new Error('已取消重新登入'), { code: 'auth/user-cancelled' });

export const WRONG_ACCOUNT_MESSAGE =
  '選到的 Google 帳號和剛才登入的不同，已經幫你登出。';

/**
 * 重新登入取憑證。popup() 開 Google 視窗並回傳 token；若要驗證碼會丟
 * multi-factor-auth-required，改由 mfa(error) 完成。
 * - actorId 是伺服器驗證過的工作階段帳號，也是唯一的比對基準。不能用 user.uid：
 *   Firebase 的驗證碼路徑不檢查 uid，選錯一次就把 user 改成另一個帳號。
 * - 選到另一個帳號：不存、不回傳，並呼叫 onWrongAccount 結束登入。這時 Firebase 已經
 *   換成那個帳號，所以取消或中途失敗也要先比對，不能只回「已取消」。
 * - Google 視窗完成前就收到 reauth-cancel：直接拒絕，不開驗證碼框、不存。
 * - 驗證碼框取消後，送出的登入仍可能完成：mfa 的第二個參數讓它在登入完成時
 *   當場再比對一次帳號。結束登入只會執行一次。
 */
export async function obtainFreshIdToken({
  actorId,
  user,
  reuse,
  popup,
  mfa,
  onWrongAccount = () => {},
  events = globalThis.window
}) {
  if (!actorId) throw new Error('請先登入');
  const reused = reuse.get(actorId);
  if (reused !== undefined) return reused;
  let cancelled = false;
  const onCancel = () => {
    cancelled = true;
  };
  const cancelledError = reauthCancelled;
  events.addEventListener('beauessence:reauth-cancel', onCancel);
  let mismatch;
  const assertSameAccount = (uid) => {
    if (uid === actorId) return;
    if (mismatch === undefined) {
      mismatch = Object.assign(new Error('reauth account mismatch'), {
        userMessage: WRONG_ACCOUNT_MESSAGE
      });
      reuse.clear();
      onWrongAccount();
    }
    throw mismatch;
  };
  const attempt = async () => {
    try {
      return await popup();
    } catch (error) {
      if (error?.code !== 'auth/multi-factor-auth-required') throw error;
      if (cancelled) throw cancelledError();
      return mfa(error, assertSameAccount);
    }
  };
  try {
    const [result] = await Promise.allSettled([attempt()]);
    assertSameAccount(user.uid);
    if (cancelled) throw cancelledError();
    if (result.status === 'rejected') throw result.reason;
    reuse.save(actorId, result.value);
    return result.value;
  } finally {
    events.removeEventListener('beauessence:reauth-cancel', onCancel);
  }
}

/**
 * 只有網路中斷，或確知來自伺服器且與身分無關（不是 401／403）的讀取失敗，才保留
 * 登入狀態並就地提供重新讀取；其餘照舊回到登入（fail closed）。
 */
export function isRecoverableLoadError(error) {
  return (
    error?.code === 'NETWORK_ERROR' ||
    (typeof error?.status === 'number' &&
      error.status !== 401 &&
      error.status !== 403)
  );
}

async function renderOrShowLoadError(ops) {
  try {
    await ops.renderApplication();
  } catch (error) {
    if (!isRecoverableLoadError(error)) throw error;
    ops.showLoadError(error);
  }
}

function failPendingReauthentication() {
  if (sessionStorage.getItem('calPilotCsrf') !== null) {
    window.__beauessenceReauthBridgeReady = false;
    window.__beauessenceReauthBridgeFailed = true;
    window.dispatchEvent(new Event('beauessence:reauth-bridge-failed'));
  }
}

/** 開機檔案或登入元件載入失敗：在開機狀態區說明，並提供重新整理。 */
export function showBootFailure() {
  const status = document.getElementById?.('cal-pilot-boot-status');
  if (!status) return;
  // 這個 class 會把開機狀態區藏起來。
  document.documentElement.classList.remove('calendar-pilot-active');
  status.textContent = '工作臺打不開，請檢查網路後重新整理';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button button-primary';
  button.textContent = '重新整理';
  button.addEventListener('click', () => location.reload());
  status.append(button);
}

/** 登入後重新載入，或把畫面交給工作臺，這麼久還沒換過去就說明並給人重新讀取。 */
export const STUCK_MS = 10_000;

/**
 * CAL-PILOT 開機順序：先確認伺服器設定，再由伺服器 /me 驗證身分，驗證通過才交給
 * 工作臺或 Calendar 介面；登出進行中或驗證世代改變時一律停手。
 *
 * Firebase SDK 與畫面操作由入口檔透過 ops 注入：initializeAuth(config) 回傳 auth、
 * mountRoot()、setCsrfToken(value)、registerReauthBridge()、bootStatusView(message)、
 * showLogin(message)、showLoadError(error)、showLogoutLocked()、
 * renderApplication()、handoffToStaffWorkbench()、awaitFirstAuthState(auth)、
 * completeGoogleSignIn({ loginSecondFactor })。
 */
export async function bootCalendarPilot(ops) {
  const bootGeneration = calendarPilotAuthenticationGeneration();
  if (
    location.pathname === '/booking' ||
    location.pathname.endsWith('/patient.html')
  ) {
    document.documentElement.classList.add('synthetic-workbench-ready');
    return;
  }
  if (isCalendarPilotLogoutInProgress(sessionStorage)) {
    failPendingReauthentication();
    // 登出沒完成時重新登入一定會被這裡擋下；日曆畫面改提供重試登出。
    if (wantsCalendarPilotOverlay()) {
      document.documentElement.classList.add('calendar-pilot-active');
      ops.mountRoot();
      ops.showLogoutLocked();
      return;
    }
    document.documentElement.classList.add('synthetic-workbench-ready');
    return;
  }
  const configResponse = await fetch('/v1/calendar-session/client-config', {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' }
  }).catch(() => undefined);
  const config =
    configResponse?.ok === true
      ? await configResponse.json().catch(() => undefined)
      : undefined;
  const loggingOut = isCalendarPilotLogoutInProgress(sessionStorage);
  if (config === undefined) {
    failPendingReauthentication();
    // 登出進行中由重試登出的說明卡接手；其他情況（含已登入）都沒有東西可顯示。
    if (loggingOut)
      document.documentElement.classList.add('synthetic-workbench-ready');
    else showBootFailure();
    return;
  }
  if (loggingOut) return;
  // 讀取期間登入過期（工作臺收到 401）：畫面還沒掛上，從頭再走一次，進到登入。
  if (bootGeneration !== calendarPilotAuthenticationGeneration())
    return bootCalendarPilot(ops);
  const calendarPilotWorkbench = wantsCalendarPilotOverlay();
  document.documentElement.classList.add('calendar-pilot-active');
  ops.mountRoot();
  let auth;
  try {
    auth = ops.initializeAuth(config);
  } catch (error) {
    failPendingReauthentication();
    throw error;
  }
  ops.registerReauthBridge();
  window.__beauessenceReauthBridgeFailed = false;
  window.__beauessenceReauthBridgeReady = true;
  window.dispatchEvent(new Event('beauessence:reauth-bridge-ready'));
  // 填到一半的內容清掉了（逾時、停用、別處登出）：停在登入畫面，等人按登入才登入。
  // 旗標由登入鈕拿掉（calendar-pilot-entry.js）。
  if (sessionStorage.getItem(CALENDAR_PILOT_ASK_SIGN_IN_KEY) !== null) {
    clearCalendarPilotClientAuthState(sessionStorage);
    ops.showLogin(SESSION_EXPIRED_MESSAGE);
    return;
  }
  const cachedCsrf = sessionStorage.getItem('calPilotCsrf');
  // 已經登入、要去工作臺：接著開機畫面的同一句，不再唸，也不變回「正在完成登入…」。
  if (cachedCsrf !== null && !calendarPilotWorkbench)
    ops.bootStatusView('正在讀取工作臺資料…', { silent: true });
  else ops.bootStatusView('正在完成登入…');
  if (cachedCsrf !== null) {
    ops.setCsrfToken(cachedCsrf);
    try {
      const verified = await verifyCalendarPilotClientSession(
        auth.currentUser?.uid
      );
      if (!verified) {
        ops.setCsrfToken(undefined);
        if (!isCalendarPilotLogoutInProgress(sessionStorage))
          ops.showLogin(SESSION_EXPIRED_MESSAGE);
        return;
      }
      if (bootGeneration !== calendarPilotAuthenticationGeneration()) return;
      if (calendarPilotWorkbench) {
        await renderOrShowLoadError(ops);
        return;
      }
      await ops.handoffToStaffWorkbench();
      return;
    } catch (error) {
      // /me 暫時確認不了（斷線、5xx）：保留登入狀態，就地說明並提供重新整理。
      if (error?.transient === true) {
        ops.showLoadError(error, {
          heading: '暫時連不上',
          lead: '暫時無法確認登入狀態，你仍然是登入中。',
          retry: () => location.reload()
        });
        return;
      }
      clearCalendarPilotClientAuthState(sessionStorage);
      ops.setCsrfToken(undefined);
      // renderApplication replaced the login DOM before its request failed.
      // Restore the OTP region before processing a pending MFA redirect.
      ops.bootStatusView('正在完成登入…');
    }
  }
  try {
    await ops.awaitFirstAuthState(auth);
  } catch (error) {
    failPendingReauthentication();
    throw error;
  }
  try {
    // 伺服器說登入只要 Google 帳號（none）才跳過舊驗證器的設定；舊版 API 沒有這一欄。
    const { loginSecondFactor } = config;
    const result = await ops.completeGoogleSignIn({ loginSecondFactor });
    if (result.outcome === CALENDAR_PILOT_AUTH_OUTCOME.AUTHENTICATED) {
      // 去工作臺：只確認是同一個人，不告訴別的程式已經登入；工作臺等重新載入後才畫。
      if (calendarPilotWorkbench) ops.setCsrfToken(result.csrfToken);
      const verified = await verifyCalendarPilotClientSession(
        auth.currentUser?.uid,
        { publish: calendarPilotWorkbench }
      );
      if (!verified) {
        ops.setCsrfToken(undefined);
        if (!isCalendarPilotLogoutInProgress(sessionStorage))
          ops.showLogin(SESSION_EXPIRED_MESSAGE);
        return;
      }
      if (isCalendarPilotLogoutInProgress(sessionStorage)) return;
      if (calendarPilotWorkbench) {
        await renderOrShowLoadError(ops);
        return;
      }
      // 展開動畫只給真的登入的這一次；過期後重新登入（session-ended.js）不播。
      if (sessionStorage.getItem('signinMotion') === 'quiet')
        sessionStorage.removeItem('signinMotion');
      else sessionStorage.setItem('signinMotion', 'play');
      // 重新載入沒有成（網路卡住、被瀏覽器擋下）：不能一直停在「正在完成登入…」。
      setTimeout(
        () =>
          ops.showLoadError(undefined, {
            heading: '工作臺沒有打開',
            lead: '你已經登入了，但畫面沒有換過去。',
            retry: () => location.reload()
          }),
        STUCK_MS
      );
      location.reload();
      return;
    }
    if (result.outcome === CALENDAR_PILOT_AUTH_OUTCOME.NEEDS_REAUTHENTICATION) {
      ops.setCsrfToken(undefined);
      ops.showLogin(result.message);
      return;
    }
  } catch (error) {
    ops.setCsrfToken(undefined);
    ops.showLogin(signInErrorMessage(error));
    return;
  }
  ops.showLogin();
}
