// 登入過期（401）時由 admin-bootstrap.js 動態載入：同一個人 10 分鐘內在這一頁重新登入，可以
// 接著填；其他情況一律清掉、整頁重載。填到一半的內容只在這個分頁的記憶體裡，不寫進任何
// 瀏覽器儲存，也不會自動重送任何一筆。

import { renewHeldKeys } from './booking-send-keys.js';
import { CALENDAR_PILOT_ASK_SIGN_IN_KEY } from './pilot-google-totp-session.js';
import { whenFree } from './press.js';

export const HOLD_MS = 10 * 60_000;

export const HOLD_TEXT = Object.freeze({
  title: '請重新登入',
  lead: '登入過期了。10 分鐘內用同一個帳號重新登入，可以接著填剛才的內容。',
  signIn: '重新登入，接著填',
  leave: '不接著填',
  // 過期時停在不保留內容的那一頁。
  leadBare:
    '登入過期了。10 分鐘內用同一個帳號重新登入，可以回到這一頁。這一頁剛才填的不會保留。',
  signInBare: '重新登入',
  leaveBare: '不回到這一頁',
  retry: '再試一次',
  checking: '正在確認登入…',
  offline: '現在連不上，請確認網路後再按一次。',
  busy: '系統暫時沒有回應，請等一下再按一次。',
  unfinished: '還沒有登入，10 分鐘內可以再按一次。'
});

const codeOf = (error) => String(error?.code ?? '');
const isOffline = (error) =>
  error?.reason === 'OFFLINE' ||
  /^(auth\/network-request-failed|NETWORK_ERROR)$/.test(codeOf(error));
const isBusy = (error) =>
  codeOf(error) === 'auth/too-many-requests' ||
  error?.status === 429 ||
  error?.status >= 500 ||
  // 重讀工作臺資料（api-client.js）的錯誤沒有 status；斷線、逾時、5xx、429 都標可重試。
  error?.retryable === true;
// 自己關掉視窗、取消或輸錯驗證碼：不算失敗，期限內可以再按。
const isUnfinished = (error) =>
  /^auth\/(popup-closed-by-user|cancelled-popup-request|user-cancelled|invalid-verification-code|code-expired|totp-challenge-timeout)$/.test(
    codeOf(error)
  );
// 換了人、換了角色。
const isSomeoneElse = (error) =>
  /^(auth\/user-mismatch|SESSION_CHANGED)$/.test(codeOf(error));

/** 期限內還能在卡片上再試的，回傳要寫的話；其他的一律清掉。 */
function tryAgainText(error) {
  if (isOffline(error)) return HOLD_TEXT.offline;
  // 暫停預約時登不進去，等一下再按也一樣：照實說（calendar-pilot-entry.js 寫的那一句）。
  if (error?.paused === true) return error.message;
  if (isBusy(error)) return HOLD_TEXT.busy;
  if (isUnfinished(error)) return error.userMessage ?? HOLD_TEXT.unfinished;
  return undefined;
}

/** @param {boolean} kept 眼前這一頁填的留得住。 */
function drawCard(kept) {
  const make = (tag, className, text = '') =>
    Object.assign(document.createElement(tag), {
      className,
      textContent: text
    });
  const card = make('main', 'login-view');
  card.id = 'session-hold';
  card.setAttribute('aria-labelledby', 'session-hold-heading');
  const box = make('div', 'login-card');
  const heading = make('h1', '', HOLD_TEXT.title);
  heading.id = 'session-hold-heading';
  heading.tabIndex = -1;
  const status = make('p', 'login-lead');
  status.setAttribute('role', 'status');
  const button = (kind, text) =>
    Object.assign(make('button', `button button-${kind}`, text), {
      type: 'button'
    });
  const signIn = button(
    'primary',
    kept ? HOLD_TEXT.signIn : HOLD_TEXT.signInBare
  );
  signIn.disabled = true;
  const retry = button('secondary', HOLD_TEXT.retry);
  retry.hidden = true;
  const leave = button(
    'tertiary',
    kept ? HOLD_TEXT.leave : HOLD_TEXT.leaveBare
  );
  box.append(
    heading,
    make('p', 'login-lead', kept ? HOLD_TEXT.lead : HOLD_TEXT.leadBare),
    status,
    signIn,
    retry,
    leave
  );
  card.append(box);
  document.body.prepend(card);
  heading.focus();
  return { card, status, signIn, retry, leave };
}

/**
 * @param {{
 *   id: string, role: string, at: number, ran: number, kept: boolean,
 *   loadClient: () => Promise<any>,
 *   putBack: (open: () => boolean, uncover: () => void) => Promise<void>,
 *   forget: () => void
 * }} ports `at`、`ran`＝收到 401 時的 `Date.now()` 與 `performance.now()`；`kept`＝眼前這一頁
 *   填的留得住；`putBack` 重讀資料、再核對一次人、把工作臺放回來，
 *   放之前先叫 `uncover` 收起說明卡。
 */
export function holdSession({
  id,
  role,
  at,
  ran,
  kept,
  loadClient,
  putBack,
  forget
}) {
  const { card, status, signIn, retry, leave } = drawCard(kept);
  const listening = new AbortController();
  let client;
  let stopWatching = () => {};
  let timer;
  let signedIn = false;
  let over = false;
  let latest = at;

  const stop = () => {
    over = true;
    window.clearTimeout(timer);
    listening.abort();
    stopWatching();
    // 驗證碼框還開著就收掉。
    window.dispatchEvent(new Event('beauessence:reauth-cancel'));
  };
  const reload = (ask) => {
    if (ask) sessionStorage.setItem(CALENDAR_PILOT_ASK_SIGN_IN_KEY, '1');
    location.reload();
  };
  /** 清掉、回到登入畫面。`signOut`：選到別的帳號，連這台電腦上的 Google 登入一起清。 */
  const clear = ({ signOut = false } = {}) => {
    if (over) return;
    stop();
    forget();
    if (signOut)
      Promise.resolve(client.signOutCalendarPilotFirebase())
        .catch(() => {})
        .then(() => reload(true));
    else reload(true);
  };
  // 過了多久，兩個都看、以久的為準：電腦睡著時 `performance` 可能不走，`Date` 會被往回調。
  const spent = () => Math.max(Date.now() - at, performance.now() - ran);
  /** 還在期限內？時間到、或電腦的時鐘往回走，當場清掉。 */
  const open = () => {
    if (over) return false;
    const now = Date.now();
    if (now >= latest && spent() < HOLD_MS) {
      latest = now;
      return true;
    }
    clear();
    return false;
  };
  const tick = () => {
    if (open()) timer = window.setTimeout(tick, Math.max(HOLD_MS - spent(), 1));
  };

  /** 先確認這個帳號沒有被停用、也沒有在別處登出，登入鈕才能按。 */
  const check = async () => {
    retry.hidden = true;
    status.textContent = HOLD_TEXT.checking;
    try {
      client ??= await whenFree(loadClient());
      const unwatch = await whenFree(
        client.watchCalendarPilotSignOut(id, () => clear())
      );
      if (over) return unwatch?.();
      stopWatching = unwatch ?? stopWatching;
    } catch (error) {
      if (!open()) return undefined;
      // 沒有網路才留著；停用、別處登出、程式下載不到都清掉。
      const text =
        client !== undefined &&
        (isOffline(error) || isBusy(error) || /internal/.test(codeOf(error)))
          ? (tryAgainText(error) ?? HOLD_TEXT.busy)
          : undefined;
      if (text === undefined) return clear();
      status.textContent = text;
      retry.hidden = false;
      return undefined;
    }
    status.textContent = '';
    signIn.disabled = false;
    return undefined;
  };

  const finish = async (signing) => {
    try {
      await whenFree(signing);
      signedIn = true;
      if (!open()) return;
      await putBack(open, () => card.remove());
      if (over) return;
    } catch (error) {
      if (!open()) return;
      if (isSomeoneElse(error)) return void clear({ signOut: true });
      const text = tryAgainText(error);
      if (text === undefined) return void clear();
      status.textContent = text;
      signIn.disabled = false;
      signIn.focus();
      return;
    }
    // 工作臺已經放回來了。
    stop();
    renewHeldKeys(at);
  };

  signIn.addEventListener('click', () => {
    if (signIn.disabled || !open()) return;
    signIn.disabled = true;
    // Google 視窗關掉後，SDK 大約 8 秒才會說。
    status.textContent = HOLD_TEXT.checking;
    // 要在這一下點擊裡就開視窗，前面不能等任何東西；已經登入、只差重讀的不再開。
    void finish(
      signedIn
        ? undefined
        : client.resumeCalendarPilotSignIn({ actorId: id, role, open })
    );
  });
  retry.addEventListener('click', () => {
    if (open()) void check();
    // 按下的那顆收起來了，焦點不掉到頁首。
    signIn.closest('main')?.querySelector('h1')?.focus();
  });
  leave.addEventListener('click', () => {
    if (over) return;
    stop();
    forget();
    reload(false);
  });

  const on = (target, type, run, options = {}) =>
    target.addEventListener(type, run, {
      signal: listening.signal,
      ...options
    });
  on(document, 'visibilitychange', open);
  on(window, 'focus', open);
  // 工作臺的快捷鍵與 Esc 還在聽：不能動到收起來的內容。預設動作（Tab、Enter）照常；
  // 驗證碼框裡的不管。
  on(
    window,
    'keydown',
    (event) => {
      if (event.target?.closest?.('dialog') == null)
        event.stopImmediatePropagation();
    },
    { capture: true }
  );
  // 離開這一頁就當場清空；瀏覽器把整頁留著、按上一頁又放回來時，重新載入。
  on(window, 'pagehide', () => {
    stop();
    forget();
    window.addEventListener('pageshow', (event) => {
      if (event.persisted) reload(true);
    });
  });
  tick();
  if (!over) void check();
}
