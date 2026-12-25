import { assertRenderable } from '../public/modules/trusted-html.js';
import { clearCoverForFocus } from '../public/modules/scroll-motion.js';
import { showSessionEnded } from '../public/modules/session-ended.js';
import { activateFormPlaceholders } from '../public/modules/form-placeholders.js';
import { getApps, initializeApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  TotpMultiFactorGenerator,
  getAuth,
  getMultiFactorResolver,
  getRedirectResult,
  multiFactor,
  onAuthStateChanged,
  reauthenticateWithPopup,
  signInWithRedirect,
  signOut
} from 'firebase/auth';
import {
  firstAuthStateChanged,
  resolveBootUser
} from '../public/modules/pilot-auth-state.js';
import {
  CALENDAR_PILOT_LOGOUT_INCOMPLETE_TEXT,
  verifyCalendarPilotClientSession,
  calendarPilotVerifiedActor,
  completeGoogleSignIn as completeGoogleTotpSignIn,
  isCalendarPilotLogoutInProgress,
  registerCalendarPilotReauthenticationBridge,
  teardownCalendarPilotSessions
} from '../public/modules/pilot-google-totp-session.js';
import {
  bootCalendarPilot,
  createReauthReuse,
  isRecoverableLoadError,
  normalizeTotpCode,
  obtainFreshIdToken,
  WRONG_ACCOUNT_MESSAGE,
  showBootFailure
} from './calendar-pilot-boot.js';
import { totpHelp } from './totp-help.js';
import {
  MAINTAINER_HREF,
  REVIEW_HREF,
  planCalendarScreen
} from './calendar-pilot-views.js';
import { promptReauthTotp } from './reauth-totp-dialog.js';
import { clearSavedFirebaseSignIn } from './saved-firebase-sign-in.js';
import {
  createAppointmentCancel,
  createBookingHandoff,
  createCandidateReview,
  createTakeoverHandoff,
  isLocked,
  lockButton
} from './calendar-pilot-actions.js';
import { calendarBlockTakesSlot } from '../public/vendor/domain/calendar-slot-occupancy.js';
import {
  allClear,
  candidateDetail,
  candidateGroup,
  candidateHeadline,
  candidateSubject,
  compareRows,
  lacksClinicTime,
  needsBooking,
  displayTime,
  fillSlotPicker,
  googleDayUrl,
  isGone,
  outcomeMessage,
  patientLabel,
  rangeParts,
  readableLabel,
  renderComparison,
  emptyListText,
  incompleteListNotice,
  oldestWait,
  shownCandidate,
  staleSyncNotice,
  syncMetrics,
  taipeiClock,
  takeoverBlock,
  timeParts,
  whenSpans
} from './calendar-pilot-review.js';

const API = '/v1';
const CALENDAR_PILOT_FIREBASE_APP = 'calendar-pilot';
let csrfToken;
let auth;
let root;
let logoutBusy = false;
let candidateAwaitingBooking;
let workbenchTitle;
let currentView = 'review';
const OPTIONAL_READS = [
  '/calendar/availability',
  '/calendar/synthetic-patients'
];
const MAINTAINER_DENIED = '這一頁只有維護者可以使用。';
const FILTERS = {
  all: '全部',
  appointment: '預約',
  busy: '忙碌',
  look: '要看一下'
};

function calendarPilotFirebaseApp(config) {
  const existing = getApps().find(
    (app) => app.name === CALENDAR_PILOT_FIREBASE_APP
  );
  return existing ?? initializeApp(config, CALENDAR_PILOT_FIREBASE_APP);
}

/** 只動這台電腦上的登入，不連網路：斷線或維護中也要做得完。 */
export async function signOutCalendarPilotFirebase() {
  reauthReuse.clear();
  await (auth === undefined ? clearSavedFirebaseSignIn() : signOut(auth));
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const NETWORK_ERROR_MESSAGE = '網路連線中斷，請確認網路後再試一次。';
const GENERIC_ERROR_MESSAGE = '目前無法完成操作，請稍後再試。';

async function request(path, options = {}) {
  const headers = { Accept: 'application/json', ...(options.headers ?? {}) };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (csrfToken !== undefined && (options.method ?? 'GET') !== 'GET')
    headers['X-CSRF-Token'] = csrfToken;
  let response;
  try {
    response = await fetch(`${API}${path}`, {
      ...options,
      headers,
      credentials: 'same-origin'
    });
  } catch (cause) {
    const error = new Error(NETWORK_ERROR_MESSAGE, { cause });
    error.code = 'NETWORK_ERROR';
    throw error;
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    // API 的訊息是固定中文；代理或 SDK 的英文原文不給員工看。
    const message = body?.error?.message;
    const error = new Error(
      typeof message === 'string' && /[\u4e00-\u9fff]/.test(message)
        ? message
        : GENERIC_ERROR_MESSAGE
    );
    error.code = body?.error?.code ?? 'REQUEST_FAILED';
    error.status = response.status;
    error.reason = body?.error?.reason;
    throw error;
  }
  return body;
}

/**
 * 錯誤留在發生的那張卡片或表單裡，直到下一次結果；不用會自己消失的提示。
 * 清單在送出期間重畫過：寫到同一筆現在的卡片，已經不在清單上就寫到狀態列。
 */
function showInlineError(container, error) {
  const text = errorText(error);
  // 還沒放進頁面的整頁說明照常寫；只有清單裡的一筆會被重畫換掉。
  if (!container.isConnected && container.tagName === 'LI') {
    container = candidateCard(container.dataset.candidateId);
    if (container === null) {
      announce(text, 'error');
      return undefined;
    }
  }
  let node = container.querySelector(':scope > [data-inline-error]');
  if (node === null) {
    node = document.createElement('p');
    node.className = 'cp-alert';
    node.dataset.tone = 'error';
    node.dataset.inlineError = '';
    node.setAttribute('role', 'alert');
    container.append(node);
  }
  node.textContent = text;
  return node;
}

function errorText(error) {
  if (typeof error === 'string') return error;
  return currentView === 'maintainer' && error?.status === 403
    ? MAINTAINER_DENIED
    : (error?.message ?? GENERIC_ERROR_MESSAGE);
}

/**
 * 不可復原的動作先問一次：寫出對象與後果，預設焦點在「返回，不處理」。
 * 回傳 true 才送出；關閉後焦點回到原按鈕。
 */
function confirmAction({ title, detail, confirmLabel, plain }, opener) {
  return new Promise((resolve) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'cp-dialog';
    const body = document.createElement('div');
    body.className = 'cp-correction';
    const heading = document.createElement('h2');
    heading.id = 'cp-confirm-heading';
    heading.textContent = title;
    const text = document.createElement('p');
    text.id = 'cp-confirm-detail';
    text.textContent = detail;
    dialog.setAttribute('aria-labelledby', heading.id);
    dialog.setAttribute('aria-describedby', text.id);
    const actions = document.createElement('div');
    actions.className = 'cp-actions';
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'cp-button';
    back.textContent = '返回，不處理';
    back.addEventListener('click', () => dialog.close());
    const go = document.createElement('button');
    go.type = 'button';
    go.className = `cp-button cp-button-${plain ? 'primary' : 'danger'}`;
    go.textContent = confirmLabel;
    go.addEventListener('click', () => dialog.close('confirm'));
    actions.append(back, go);
    body.append(heading, text, actions);
    dialog.append(body);
    dialog.addEventListener(
      'close',
      () => {
        const confirmed = dialog.returnValue === 'confirm';
        dialog.remove();
        opener.focus();
        resolve(confirmed);
      },
      { once: true }
    );
    root.append(dialog);
    dialog.showModal();
    back.focus();
  });
}

/**
 * 結果訊息寫在待審區塊頂端的狀態列（role=status，預留一行，平時是篩選筆數）。
 * 有結果時才黏在畫面上緣；它在篩選列之後，不會蓋到登出或重新整理。結果留到
 * 下一次重讀或換篩選，不會自己消失。near 是發生地點：清單以外的動作（建立、
 * 改期、切換來源）在那裡另放一行看得到的提示，狀態列負責報讀。
 */
let statusMessage = null;
let filterSummary = '';
let statusPaint = 0;

/** 隔一個畫面再做：先前的改變（例如清空）已經畫出來、報讀器也看得到之後。 */
function afterNextFrame(callback) {
  requestAnimationFrame(() => requestAnimationFrame(callback));
}

/**
 * 樣式（黏住與否）馬上換，文字先清空、隔一個畫面才寫入：狀態列剛被搬進新畫面，
 * 或和上一則訊息相同時，報讀器（尤其 VoiceOver）才會播報。
 */
function paintStatus() {
  const line = root.querySelector('[data-status-line]');
  if (line === null) return;
  if (statusMessage === null) delete line.dataset.tone;
  else line.dataset.tone = statusMessage.tone;
  line.textContent = '';
  // 同一段時間內連續更新只寫最後一次，同一則訊息不會被寫入兩遍。
  const paint = ++statusPaint;
  afterNextFrame(() => {
    if (paint === statusPaint)
      line.textContent = statusMessage?.text ?? filterSummary;
  });
}

/** 不帶文字就是收掉上一則：下一筆送出時，畫面上不能還留著上一筆的「已新增」。 */
function announce(text, tone = 'info', near) {
  statusMessage = text ? { text, tone } : null;
  paintStatus();
  if (near === undefined || near === null) return;
  const note = document.createElement('p');
  note.className = 'cp-alert';
  note.dataset.tone = tone === 'error' ? 'error' : 'success';
  note.dataset.resultNote = '';
  note.textContent = text;
  near.after(note);
}

/**
 * 焦點落在黏著的狀態列底下時讓開（共用 helper）；狀態列平常顯示篩選摘要，沒有
 * tone 時不處理。paintStatus 隔一個畫面才寫入文字，先等它寫完，helper 才量得到高度。
 */
function keepFocusClearOfStatus(event) {
  const line = root.querySelector('[data-status-line]');
  if (line?.dataset.tone === undefined) return;
  const target = event.target;
  afterNextFrame(() => clearCoverForFocus(target, line));
}

function idempotency(prefix) {
  return `${prefix}_${crypto.randomUUID().replaceAll('-', '')}`;
}

/** @param {{ enrollmentKey?: string, error?: string }} [options] */
function promptTotp({ enrollmentKey, error: retryReason } = {}) {
  return new Promise((resolve) => {
    const region = root.querySelector('[data-otp-region]');
    region.hidden = false;
    region.innerHTML = assertRenderable(`
      <div class="cp-otp">
        <h2>${enrollmentKey ? '設定手機驗證器' : '輸入 6 位數驗證碼'}</h2>
        ${enrollmentKey ? `<p>請把下面這串金鑰加進驗證器 App，它只出現一次，設好前別關這頁。</p><code class="cp-secret">${escapeHtml(enrollmentKey)}</code>` : ''}
        ${totpHelp}
        <div data-client-form data-otp-form class="cp-form">
          <label class="cp-full">驗證碼<input name="code" inputmode="numeric" autocomplete="one-time-code" aria-describedby="cp-otp-error" required /></label>
          <p class="cp-alert cp-full" data-tone="error" role="alert" id="cp-otp-error" data-otp-error hidden></p>
          <button class="cp-button cp-button-primary cp-full" type="submit">驗證並繼續</button>
        </div>
      </div>`);
    activateFormPlaceholders(region);
    const form = region.querySelector('[data-otp-form]');
    // 負責人要求（F-W12-07）：進到驗證碼這一步就能直接輸入。
    region.querySelector('[name="code"]')?.focus();
    const retryAlert = retryReason
      ? region.querySelector('[data-otp-error]')
      : null;
    if (retryAlert !== null) {
      // 先顯示空的，下一個畫面才寫入文字，報讀器才會播報。
      retryAlert.hidden = false;
      region
        .querySelector('[name="code"]')
        ?.setAttribute('aria-invalid', 'true');
      afterNextFrame(() => {
        retryAlert.textContent = retryReason;
      });
    }
    const onSubmit = (event) => {
      event.preventDefault();
      const code = normalizeTotpCode(
        new FormData(event.currentTarget).get('code')
      );
      if (code === undefined) {
        const error = region.querySelector('[data-otp-error]');
        const input = region.querySelector('[name="code"]');
        if (error !== null) {
          error.textContent = '請輸入 6 位數字。';
          error.hidden = false;
        }
        input?.setAttribute('aria-invalid', 'true');
        input?.focus();
        form.addEventListener('submit', onSubmit, { once: true });
        return;
      }
      region.hidden = true;
      resolve(code);
    };
    form.addEventListener('submit', onSubmit, { once: true });
  });
}

const reauthReuse = createReauthReuse();
// 商務區收到伺服器 401 時送出；沿用中的驗證已被拒絕，不能再給下一次。
window.addEventListener('beauessence:reauth-discard', () =>
  reauthReuse.clear()
);

// 只有工作臺會要求重新登入。說明卡要先出現：登出一開始就會清掉登入狀態。登出沒完成
// 時重新載入，開機流程會顯示「登出未完成」與重試。
function endSessionAfterWrongAccount() {
  showSessionEnded(WRONG_ACCOUNT_MESSAGE);
  teardownCalendarPilotSessions({
    deleteServerSession: () =>
      request('/calendar-session', { method: 'DELETE' }),
    signOut: () => signOutCalendarPilotFirebase(),
    storage: sessionStorage
  }).catch(() => location.reload());
}

async function freshIdToken() {
  const user = auth?.currentUser;
  if (!user) throw new Error('請先登入');
  // 同一帳號 8 分鐘內沿用上一次驗證，不再開 Google 視窗（伺服器上限 10 分鐘）。
  return obtainFreshIdToken({
    actorId: calendarPilotVerifiedActor()?.actorId,
    user,
    reuse: reauthReuse,
    onWrongAccount: endSessionAfterWrongAccount,
    popup: async () => {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      const result = await reauthenticateWithPopup(user, provider);
      return result.user.getIdToken(true);
    },
    mfa: async (error, assertSameAccount) => {
      const resolver = getMultiFactorResolver(auth, error);
      const hint = resolver.hints.find(
        (item) => item.factorId === TotpMultiFactorGenerator.FACTOR_ID
      );
      if (!hint)
        throw new Error('這個帳號還沒有設定手機驗證器', { cause: error });
      // 輸錯時沿用同一個 resolver 在框內重試，最多三次。
      return promptReauthTotp({
        verify: async (code) => {
          const result = await resolver.resolveSignIn(
            TotpMultiFactorGenerator.assertionForSignIn(hint.uid, code)
          );
          // 取消之後登入仍可能完成，所以在這裡當場比對帳號。
          assertSameAccount(result.user.uid);
          return result.user.getIdToken(true);
        }
      });
    }
  });
}

async function completeGoogleSignIn() {
  return completeGoogleTotpSignIn({
    getRedirectResult: () => getRedirectResult(auth),
    getMultiFactorResolver: (error) => getMultiFactorResolver(auth, error),
    totp: TotpMultiFactorGenerator,
    multiFactor,
    signOut: () => {
      reauthReuse.clear();
      return signOut(auth);
    },
    resolveBootUser: ({ redirectResult }) =>
      resolveBootUser({
        redirectResult,
        onAuthStateChanged: (callback) => onAuthStateChanged(auth, callback),
        currentUser: () => auth.currentUser
      }),
    promptTotp,
    getIdToken: (user, forceRefresh) => user.getIdToken(forceRefresh),
    createCalendarSession: (idToken) =>
      request('/calendar-session', {
        method: 'POST',
        body: JSON.stringify({ idToken })
      }),
    storage: sessionStorage
  });
}

function showLogin(statusMessage) {
  loginView();
  if (!statusMessage) return;
  const node = root.querySelector('[data-login-status]');
  if (node !== null) node.textContent = statusMessage;
}

// 標誌與描繪動畫用到才載入；讀不到時留著替代文字。
const LOGIN_MARK =
  '<img class="login-mark" alt="一森渼 Beau Essence" width="760" height="1480" />';
function showLoginMark() {
  import('../public/modules/signin-motion.js')
    .then((motion) => motion.showLockup(root.querySelector('img.login-mark')))
    .catch(() => {});
}

function bootStatusView(message) {
  root.innerHTML = assertRenderable(`
    <main class="login-view" aria-labelledby="cp-boot-heading">
      <section class="login-card">
        ${LOGIN_MARK}
        <h1 id="cp-boot-heading" class="visually-hidden">診所工作臺</h1>
        <p data-login-status role="status" aria-live="polite">${escapeHtml(message)}</p>
        <div data-otp-region hidden></div>
      </section>
    </main>`);
  showLoginMark();
}

/** 登入卡與讀取失敗也用在工作臺：只有日曆審核的入口才寫日曆、給返回工作臺。 */
const onReviewPage = () =>
  new URLSearchParams(location.search).get('calendarPilot') === '1';
const BACK_TO_WORKBENCH =
  '<a class="cp-button" href="/staff" data-back-to-workbench>返回工作臺</a>';

function loginView() {
  root.innerHTML = assertRenderable(`
    <main class="login-view" aria-labelledby="cp-login-heading">
      <section class="login-card">
        ${LOGIN_MARK}
        <h1 id="cp-login-heading" class="visually-hidden">${onReviewPage() ? '日曆審核登入' : '員工登入'}</h1>
        <p class="login-note" data-login-status role="status" aria-live="polite"></p>
        <button class="cp-button cp-button-primary" data-google-login type="button">用 Google 帳號登入</button>
        <p class="login-lead">只有診所員工可以登入。</p>
        <p class="login-lead">這是測試網站，只放測試資料：請不要輸入真實客人的姓名、電話或病歷。</p>
        <div data-otp-region hidden></div>
      </section>
    </main>`);
  showLoginMark();
  root
    .querySelector('[data-google-login]')
    .addEventListener('click', async () => {
      const status = root.querySelector('[data-login-status]');
      status.textContent = '正在前往 Google 登入…';
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      try {
        await signInWithRedirect(auth, provider);
      } catch {
        status.textContent =
          '現在連不到 Google 登入，請重新整理再試；一直不行請找主管。';
      }
    });
}

/** 讀取失敗（不是 401）時保留登入狀態，就地說明並提供重新讀取。 */
function showLoadError(
  error,
  {
    heading = '日曆審核',
    lead = '目前無法讀取日曆資料。',
    retry = renderApplication
  } = {}
) {
  root.innerHTML = assertRenderable(`
    <main class="login-view" aria-labelledby="cp-load-heading">
      <section class="login-card">
        <h1 id="cp-load-heading">${escapeHtml(heading)}</h1>
        <p class="cp-alert" data-tone="error" role="alert" data-load-error></p>
        <button class="cp-button cp-button-primary" data-reload type="button">重新讀取</button>
        ${onReviewPage() ? BACK_TO_WORKBENCH : ''}
      </section>
    </main>`);
  root.querySelector('[data-load-error]').textContent =
    `${lead}${error?.code === 'NETWORK_ERROR' ? NETWORK_ERROR_MESSAGE : '請稍後再試一次；一直不行請找主管。'}`;
  const button = root.querySelector('[data-reload]');
  button.addEventListener('click', async () => {
    const release = lockButton(button, '正在讀取…');
    if (release === undefined) return;
    try {
      await retry();
    } catch (next) {
      // 與開機一致：401、403 與來歷不明的錯誤回到登入流程。
      if (!isRecoverableLoadError(next)) {
        location.reload();
        return;
      }
      showLoadError(next);
      root.querySelector('[data-reload]')?.focus();
    }
  });
}

/**
 * 登出沒有完成時，重新登入一定會被開機流程擋下；這裡只提供重試登出，成功後
 * 重新載入回到一般登入。
 */
function showLogoutLocked(message = CALENDAR_PILOT_LOGOUT_INCOMPLETE_TEXT) {
  root.innerHTML = assertRenderable(`
    <main class="login-view" aria-labelledby="cp-logout-heading">
      <section class="login-card">
        <h1 id="cp-logout-heading">登出未完成</h1>
        <p id="cp-logout-reason" data-login-status role="status" aria-live="polite">${escapeHtml(message)}</p>
        <button class="cp-button cp-button-primary" data-retry-logout type="button" aria-describedby="cp-logout-reason">重試登出</button>
      </section>
    </main>`);
  const button = root.querySelector('[data-retry-logout]');
  button.addEventListener('click', async () => {
    const release = lockButton(button, '正在登出…');
    if (release === undefined) return;
    try {
      await teardownCalendarPilotSessions({
        deleteServerSession: () =>
          request('/calendar-session', { method: 'DELETE' }),
        signOut: () => signOutCalendarPilotFirebase(),
        storage: sessionStorage
      });
      csrfToken = undefined;
      location.reload();
    } catch {
      release();
      root.querySelector('[data-login-status]').textContent =
        CALENDAR_PILOT_LOGOUT_INCOMPLETE_TEXT;
      button.focus();
    }
  });
}

const FIELD_LABELS = Object.freeze({
  operationalStatus: '預約狀態'
});

const HEALTH_LABELS = Object.freeze({
  idle: '待命',
  syncing: '同步中',
  healthy: '正常',
  degraded: '異常，請通知管理者',
  expired: '已到期'
});

const VALIDATION_LABELS = Object.freeze({
  title_missing: '缺少標題',
  title_format_invalid: '標題看不出是哪位客人、初診還是回診',
  patient_code_unknown: '客人代碼不存在',
  time_missing: '缺少開始或結束時間',
  time_invalid: '開始或結束時間不對',
  appointment_all_day: '預約不能設為整天',
  appointment_duration_invalid: '預約必須為 30 分鐘',
  appointment_off_grid: '時間沒有對到時段',
  appointment_outside_hours: '那個時間沒有開放預約',
  busy_reason_unknown: '看不出忙碌的原因'
});

const UNDOABLE = '送出後無法復原。';

/**
 * 一顆決定按鈕：有 detail 就先確認，確認框標題與按鈕都用同一個後果文字。
 * result 是按下去以後的時間（ISO），寫在按鈕第二行。
 */
function decision(action, label, done, detail, result, after = UNDOABLE) {
  return {
    action,
    label,
    result,
    done,
    primary: false,
    pending: action === 'accept' ? '正在核准…' : '正在送出…',
    confirm: detail && {
      title: `${label}？`,
      detail: detail + after,
      confirmLabel: label,
      // 選哪一個時間不是刪東西：用一般的主要按鈕。
      plain: result !== undefined
    }
  };
}

/** 依候選種類寫出每顆按鈕的後果、處理中文字、完成訊息與確認內容。 */
function candidateDecisions(candidate) {
  const subject = candidateSubject(candidate);
  const name = subject.who;
  const google =
    candidate.startsAt === null ? '' : ` ${displayTime(candidate.startsAt)}`;
  // 結果訊息寫出是哪一天幾點：卡片這時已經不在清單上，看不到「這段時間」是哪段。
  // 手機上要一行放得下：變兩行會把清單往下推，Safari 不會自己捲回來。
  const handled = `已處理這一筆${google}。`;
  const clinic =
    candidate.before === null
      ? ''
      : ` ${displayTime(candidate.before.startsAt)}`;
  // 選哪一個時間：診所與 Google 日曆各寫一行結果。
  const sides = (ours, theirs, fallback) =>
    google && clinic
      ? `${name}\n診所：${ours}\nGoogle 日曆：${theirs}\n`
      : fallback;
  const useGoogle = sides(
    `從${clinic} 改成${google}`,
    `維持${google}`,
    `${name}將以 Google 日曆的版本取代診所資料。`
  );
  const moved = `${name}已改到${google || ' Google 的時間'}。`;
  const deleted = candidate.kind === 'cancel_appointment';
  // 要選哪一邊的卡片，「保留診所」一律排在前面。
  const keepClinic = deleted
    ? decision(
        'reject',
        '保留診所預約',
        `已保留${subject.booking}${clinic}。`,
        `${subject.booking}維持不變；Google 日曆會重新建立被刪除的事件。`
      )
    : decision(
        'reject',
        '保留診所的時間',
        `${name}維持${clinic || '診所的時間'}。`,
        sides(
          `維持${clinic}`,
          `從${google} 改回${clinic}`,
          `${name}維持診所的${clinic || '版本'}；Google 日曆上的${google || '變更'}會被改回。`
        ),
        candidate.before?.startsAt
      );
  if (candidate.kind === 'unmatched' || candidate.status === 'unmatched')
    return [
      candidate.suggestedPatientId
        ? decision(
            'reject',
            '標記已處理',
            handled,
            `還沒幫${candidate.suggestedPatientName}建立預約的話，請先建立；這張卡片會移除，不再提醒。`
          )
        : decision(
            'reject',
            candidate.titlePrefill ? '不新增預約' : '標記已處理',
            handled,
            isGone(candidate)
              ? 'Google 上已經沒有這筆，診所這邊不會有變動。'
              : `Google 日曆上的${name}會留著，診所這邊不會多一筆預約，這裡也不再提醒。`
          )
    ];
  if (candidate.kind === 'conflict' || candidate.status === 'conflict') {
    const keep = {
      ...keepClinic,
      action: 'resolve',
      extra: { resolution: 'system' }
    };
    // 門診預約經審核變成衝突時，只能保留診所這一邊（伺服器拒絕採用 Google）。
    if (candidate.kind !== 'conflict') return [keep];
    return [
      keep,
      {
        ...decision(
          'resolve',
          '採用 Google 的時間',
          moved,
          useGoogle,
          candidate.startsAt
        ),
        extra: { resolution: 'google' }
      }
    ];
  }
  const reject = (label) =>
    decision(
      'reject',
      label,
      handled,
      `Google 日曆上的${name}${google}不會寫入診所資料。`
    );
  if (candidate.kind === 'invalid_format') return [reject('不採用這筆事件')];
  // 已到診或看完的不能改時間：不給一顆按了一定失敗的「採用」。
  if (candidate.visit) return [keepClinic];
  if (candidate.kind === 'update_appointment')
    return [
      keepClinic,
      decision(
        'accept',
        '採用 Google 的時間',
        moved,
        useGoogle,
        candidate.startsAt,
        '之後要再改，請到工作臺改期。'
      )
    ];
  if (deleted)
    return [
      keepClinic,
      decision(
        'accept',
        '取消這筆預約',
        `已取消${subject.booking}${clinic}。`,
        `${subject.booking}${clinic} 會取消，時段會空出來。`
      )
    ];
  const [acceptLabel, rejectLabel] = {
    create_appointment: ['新增這筆預約', '不新增預約'],
    create_block: ['新增忙碌時段', '不新增忙碌'],
    update_block: ['採用 Google 的忙碌時間', '保留原忙碌時間'],
    release_block: ['解除忙碌時段', '保留忙碌時段']
  }[candidate.kind] ?? ['核准', '拒絕'];
  const done = `已${candidate.kind === 'update_block' ? '改忙碌時段' : acceptLabel}${google}。`;
  // 只有「照日曆新增預約」是單純往前走的一步，才用主要按鈕；改時間、刪除與忙碌
  // 兩顆一樣重，不替員工選邊（負責人選的樣稿）。
  const accept = {
    ...decision(
      'accept',
      acceptLabel,
      done,
      candidate.kind === 'release_block'
        ? '這段時間會重新開放給客人預約。'
        : undefined
    ),
    primary: candidate.kind === 'create_appointment'
  };
  return ['update_block', 'release_block'].includes(candidate.kind)
    ? [reject(rejectLabel), accept]
    : [accept, reject(rejectLabel)];
}

/** 卡片上的一句話：系統不能接手這一格的原因與下一步。 */
function addTakeoverNote(item, text) {
  const note = document.createElement('p');
  note.className = 'cp-subtle cp-takeover-block';
  note.dataset.takeoverBlock = '';
  note.textContent = text;
  item.querySelector('.cp-main').append(note);
}

function openInGoogle(candidate) {
  const link = document.createElement('a');
  link.className = 'cp-button';
  link.href = googleDayUrl(candidate.startsAt);
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = '在 Google 日曆打開';
  return link;
}

function candidateItem(candidate, correctionContext) {
  const item = document.createElement('li');
  item.className = 'cp-list-item cp-event';
  item.dataset.candidateId = candidate.candidateId;
  item.dataset.status = candidate.status;
  item.dataset.version = String(candidate.expectedVersion);
  item.dataset.candidateGroup = candidateGroup(candidate);
  item.innerHTML = assertRenderable(
    `<div class="cp-row"><div class="cp-main"><strong class="cp-headline"></strong><p class="cp-subtle cp-detail"></p><ul class="cp-validation" data-validation-errors></ul><p class="cp-subtle cp-meta"></p></div><dl class="cp-diff" data-candidate-diff></dl><div class="cp-actions"></div></div>`
  );
  const handmade =
    candidate.kind === 'unmatched' &&
    candidate.status === 'unmatched' &&
    candidate.suggestedPatientId === undefined &&
    !isGone(candidate);
  const block = handmade
    ? takeoverBlock(candidate, correctionContext.availability)
    : undefined;
  const headline = candidateHeadline(candidate, block);
  const mark = document.createElement('mark');
  mark.textContent = headline.mark;
  if (headline.deleted) mark.className = 'cp-mark-del';
  item.querySelector('strong').append(headline.before, mark);
  const detail = item.querySelector('.cp-detail');
  // 不能直接新增時，原因與下一步寫在下面那一段，這裡不再叫人先去約。
  if (block === undefined || candidate.titlePrefill !== undefined)
    detail.textContent = candidateDetail(candidate, handmade);
  if (detail.textContent === '') detail.remove();
  // 兩邊的時間已經在卡片上；只有時間以外的欄位變了才寫變更了什麼。
  const others = (candidate.changedFields ?? []).filter(
    (field) => field !== 'startsAt' && field !== 'endsAt'
  );
  const meta = item.querySelector('.cp-meta');
  if (others.length > 0)
    meta.textContent = `變更 ${others.map((field) => FIELD_LABELS[field] ?? '其他欄位').join('、')}`;
  else meta.remove();
  const diff = item.querySelector('[data-candidate-diff]');
  renderComparison(diff, compareRows(candidate));
  if (
    typeof candidate.suggestedPatientId === 'string' &&
    typeof candidate.suggestedPatientName === 'string'
  ) {
    // 建議的病患寫在按鈕之前，按鈕本身也寫出是誰。
    const suggestion = document.createElement('p');
    suggestion.className = 'cp-subtle';
    suggestion.textContent = `建議對應：${candidate.suggestedPatientName}`;
    item.querySelector('.cp-main').append(suggestion);
    const createBooking = document.createElement('button');
    createBooking.className = 'cp-button cp-button-primary';
    createBooking.textContent = `為${candidate.suggestedPatientName}建立預約`;
    const blocked = takeoverBlock(candidate, correctionContext.availability);
    createBooking.disabled =
      blocked?.past === true ||
      candidate.startsAt === null ||
      Number.isNaN(Date.parse(String(candidate.startsAt)));
    createBooking.addEventListener('click', () =>
      handOffCandidate(candidate, createBooking)
    );
    item.querySelector('.cp-actions').append(createBooking);
    // 系統不會接手的那一格：按之前就說約好以後還要自己做什麼。
    if (blocked !== undefined)
      addTakeoverNote(
        item,
        createBooking.disabled
          ? blocked.reason + blocked.next
          : `${blocked.reason}約好之後，請自行刪掉 Google 日曆上那一格。`
      );
  }
  if (handmade) {
    // 手打的事件：能新增就給按鈕；不能就直接寫為什麼與下一步，不等填完才說。
    if (block === undefined) {
      const takeOver = document.createElement('button');
      takeOver.className = 'cp-button cp-button-primary';
      takeOver.type = 'button';
      takeOver.textContent = '新增這筆預約';
      takeOver.addEventListener('click', () =>
        takeOverCandidate(candidate, takeOver)
      );
      item.querySelector('.cp-actions').append(takeOver);
    } else {
      // 標題已經寫了原因的，這裡只寫下一步。
      addTakeoverNote(
        item,
        candidate.titlePrefill === undefined
          ? `不能直接新增。${block.next}`
          : `不能直接新增：${block.reason}${block.next}`
      );
      if (!block.past) {
        const book = document.createElement('a');
        book.className = 'cp-button';
        book.href = '/staff#booking-section';
        book.textContent = '去建立預約';
        item.querySelector('.cp-actions').append(book);
      }
    }
  }
  const validation = item.querySelector('[data-validation-errors]');
  // 手打的事件已經寫了能不能新增、為什麼，不再說格式不合。
  const errors = handmade ? [] : candidate.validationErrors;
  for (const code of errors) {
    const error = document.createElement('li');
    error.textContent = VALIDATION_LABELS[code] ?? '有一項內容看不懂';
    validation.append(error);
  }
  if (errors.length === 0) validation.remove();
  // 只有一個原因時寫成一句話，不放項目符號。
  else if (errors.length === 1) validation.classList.add('cp-single');
  const actions = item.querySelector('.cp-actions');
  if (
    candidate.kind === 'invalid_format' &&
    candidate.status !== 'unmatched' &&
    candidate.status !== 'conflict'
  ) {
    const correct = document.createElement('button');
    correct.className = 'cp-button cp-button-primary';
    correct.textContent = '補上資料';
    // 同卡的決定還在送出時不開修正對話框（處理中只標 aria-disabled，仍收得到 click）。
    correct.addEventListener('click', async () => {
      if (isLocked(correct)) return;
      let loaded;
      try {
        loaded = await loadTools();
      } catch (error) {
        showToolsLoadFailure(item, error);
        return;
      }
      // 等檔案的時候可能已經按了別的決定，或清單重讀過：不為舊的卡片開對話框。
      if (!correct.isConnected || isLocked(correct)) return;
      loaded.openCorrectionDrawer(candidate, correctionContext, correct);
    });
    actions.append(correct);
  }
  // 看不懂或找不到是誰：原標題可能有個資，不顯示，給一顆到那一天的按鈕。
  if (item.dataset.candidateGroup === 'look' && !isGone(candidate))
    actions.append(openInGoogle(candidate));
  // 不知道診所是幾點就沒辦法選：先給重讀，決定的按鈕排在後面。
  if (lacksClinicTime(candidate)) {
    const reread = document.createElement('button');
    reread.className = 'cp-button';
    reread.textContent = '重新讀取';
    reread.addEventListener('click', () => refreshAll(reread));
    actions.append(reread);
  }
  for (const decision of candidateDecisions(candidate)) {
    const button = document.createElement('button');
    button.className = `cp-button${decision.primary ? ' cp-button-primary' : ''}`;
    button.textContent = decision.label;
    if (decision.result) {
      const result = document.createElement('span');
      result.className = 'cp-result';
      result.append(...whenSpans(timeParts(decision.result)));
      button.append(result);
    }
    button.addEventListener('click', () =>
      reviewCandidate(
        candidate,
        decision.action,
        decision.extra ?? {},
        button,
        decision
      )
    );
    actions.append(button);
  }
  if (correctionContext.expired)
    for (const button of actions.querySelectorAll('button'))
      button.disabled = true;
  return item;
}

function candidateCard(candidateId) {
  return (
    [
      ...root.querySelectorAll('[data-candidates] > li[data-candidate-id]')
    ].find((item) => item.dataset.candidateId === candidateId) ?? null
  );
}

function visibleCandidateIndex(candidateId) {
  const cards = [
    ...root.querySelectorAll('[data-candidates] > li[data-candidate-id]')
  ].filter((item) => !item.hidden);
  return Math.max(
    0,
    cards.findIndex((item) => item.dataset.candidateId === candidateId)
  );
}

/** 決定後焦點移到原位置的下一張卡；清單空了就回到清單標題。 */
function focusCandidateAt(index) {
  const cards = [
    ...root.querySelectorAll('[data-candidates] > li[data-candidate-id]')
  ].filter((item) => !item.hidden);
  const control =
    cards[Math.min(index, cards.length - 1)]?.querySelector(
      '.cp-actions button'
    );
  if (!control) {
    candidatesHeading()?.focus();
    return;
  }
  // 整顆都在畫面內才不捲動。只露出一截（包括上緣藏在黏住的狀態列底下）時，
  // 立刻捲到整顆看得見，再由 keepFocusClearOfStatus 讓出狀態列：焦點看得見比
  // 頁面不動優先（WCAG 2.4.11）。不用 focus() 自己捲：平滑捲動還沒停時，
  // 讓開邏輯量到的位置不準。
  const showWhole = () => {
    const box = control.getBoundingClientRect();
    if (box.top < 0 || box.bottom > window.innerHeight)
      control.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  };
  showWhole();
  control.focus({ preventScroll: true });
  // 狀態列的字隔一個畫面才寫入；折成兩行時會把按鈕往下推，寫完再看一次。
  afterNextFrame(showWhole);
}

async function candidateDecided(candidate, message, response) {
  forgetBooking(candidate);
  const index = visibleCandidateIndex(candidate.candidateId);
  const outcome = outcomeMessage(response);
  const decided = candidateCard(candidate.candidateId);
  if (outcome === undefined) decided?.setAttribute('data-decided', '');
  try {
    await renderApplication();
  } catch (error) {
    decided?.removeAttribute('data-decided');
    const card = candidateCard(candidate.candidateId);
    if (card !== null)
      showInlineError(
        card,
        `已送出，但清單暫時無法重新讀取。${error?.message ?? GENERIC_ERROR_MESSAGE}`
      );
    return;
  }
  const card = candidateCard(candidate.candidateId);
  if (outcome !== undefined && card !== null) {
    showInlineError(card, outcome);
    card.querySelector('.cp-actions button')?.focus();
    return;
  }
  // 沒有照按鈕的意思完成：不用成功的綠色。
  announce(outcome ?? message, outcome === undefined ? 'info' : 'error');
  focusCandidateAt(index);
}

async function candidateFailed(candidate, error, button) {
  forgetBooking(candidate);
  if (error?.status !== 409) {
    // 寫出是哪個動作、資料有沒有變。再按一次會沿用同一個識別碼，不會做兩次。
    const label = button.firstChild.textContent;
    showInlineError(
      button.closest('li'),
      error?.status < 500 && error.status !== 429
        ? `「${label}」沒有完成，資料沒有變。${errorText(error)}`
        : `${error?.code === 'NETWORK_ERROR' ? '網路斷了，' : ''}不確定「${label}」有沒有完成。請稍後再按一次，不會做兩次。`
    );
    if (button.isConnected) button.focus();
    else
      candidateCard(candidate.candidateId)
        ?.querySelector('.cp-actions button')
        ?.focus();
    return;
  }
  // 409：別人已處理或資料已更新。自動重讀清單，再把說明留在同一張卡上。
  const index = visibleCandidateIndex(candidate.candidateId);
  // 伺服器給了明確原因（例如時段已過）就照實說，不走「請通知管理者」。
  const serverReason =
    typeof error.reason === 'string' ? error.message : undefined;
  let message = '這筆剛被別人處理或更新過。清單已重新讀取，請看過再按。';
  try {
    await renderApplication();
  } catch {
    message = '這筆剛被別人處理或更新過，但清單暫時無法重新讀取。請稍後再試。';
  }
  const card = candidateCard(candidate.candidateId);
  if (card === null) {
    announce(message, 'error');
    focusCandidateAt(index);
    return;
  }
  // 重讀後版本與狀態都沒變：不是別人處理了，而是伺服器一直拒絕這筆。
  const unchanged =
    card.dataset.version === String(candidate.expectedVersion) &&
    card.dataset.status === candidate.status;
  showInlineError(
    card,
    serverReason !== undefined
      ? `${serverReason}資料沒有變。不採用時，請按卡片上的另一個按鈕。`
      : unchanged
        ? '這筆處理不了，再按也一樣，診所那筆預約可能已經不在了。資料沒有變，請通知管理者。'
        : message
  );
  card.querySelector('.cp-actions button')?.focus();
}

window.addEventListener(
  'beauessence:calendar-booking-created',
  async (event) => {
    const { candidateId, takeover } =
      /** @type {CustomEvent} */ (event).detail ?? {};
    if (
      typeof candidateId !== 'string' ||
      candidateId !== candidateAwaitingBooking ||
      root === undefined
    )
      return;
    candidateAwaitingBooking = undefined;
    document.documentElement.classList.add('calendar-pilot-active');
    document.body.append(root);
    bookings = new Map();
    try {
      await renderApplication();
      announce(
        takeover === true
          ? '預約已建立，日曆上原本那一格已交給系統。'
          : '預約已建立。請到 Google 日曆刪掉原本那一格，再按「標記已處理」。'
      );
    } catch {
      announce(
        `預約已建立，但待確認清單暫時無法重新讀取；請稍後重新整理頁面${takeover === true ? '' : '，刪掉 Google 日曆上原本那一格，再標記已處理'}。`,
        'error'
      );
    }
  }
);

const TOOLS_FAILED =
  '這個功能目前無法載入，請檢查網路後重新整理頁面，再試一次。';
let tools;
/**
 * 第一次用到才載入。沒抓到就丟出看得懂的訊息：瀏覽器會記住失敗的模組，同一個
 * 網址再 import 也不會重抓，所以重試只能重新整理頁面（作法同 settings-page）。
 */
async function loadTools() {
  if (tools !== undefined) return tools;
  try {
    const module = await import('../public/modules/calendar-pilot-tools.js');
    tools = module.createTools({
      activateFormPlaceholders,
      announce,
      appointmentsHeading,
      assertRenderable,
      candidateDecided,
      cancelAppointment,
      displayTime,
      empty,
      fillSlotPicker,
      getRoot: () => root,
      idempotency,
      lockButton,
      openInGoogle,
      patientLabel,
      rangeParts,
      readableLabel,
      rerender: renderApplication,
      request,
      showInlineError,
      timeParts,
      takesSlot: calendarBlockTakesSlot,
      whenSpans,
      GENERIC_ERROR_MESSAGE,
      UNDOABLE
    });
    return tools;
  } catch {
    throw new Error(TOOLS_FAILED);
  }
}

/** 工具沒載入：錯誤訊息後面附「重新整理頁面」。 */
function showToolsLoadFailure(container, error) {
  const note = showInlineError(container, error);
  if (note === undefined) return;
  note.dataset.toolsFailed = '';
  if (note.querySelector('button') !== null) return;
  const reload = document.createElement('button');
  reload.className = 'cp-button';
  reload.type = 'button';
  reload.textContent = '重新整理頁面';
  reload.addEventListener('click', () => location.reload());
  note.append(' ', reload);
}

function appointmentsHeading() {
  return root.querySelector('[data-appointments]')?.previousElementSibling;
}

const reviewCandidate = createCandidateReview({
  request,
  idempotency,
  confirmAction,
  onSend: () => announce(),
  onDecided: candidateDecided,
  onFailed: candidateFailed
});
const cancelAppointment = createAppointmentCancel({
  request,
  idempotency,
  confirmAction,
  onDone: async (message, button) => {
    try {
      await renderApplication();
    } catch (error) {
      showInlineError(
        button.closest('li'),
        `預約已取消，但清單暫時無法重新讀取。${error?.message ?? GENERIC_ERROR_MESSAGE}`
      );
      return;
    }
    announce(message, 'info', appointmentsHeading());
  },
  onFailed: (error, button) => {
    showInlineError(button.closest('li'), error);
    button.focus();
  }
});
const handoff = {
  handoffToStaffWorkbench,
  announce,
  setAwaitingCandidate: (candidateId) => {
    candidateAwaitingBooking = candidateId;
  },
  target: window,
  // 重讀整份清單再找這一筆：伺服器沒有單筆讀取，不新增端點。
  readCandidate: async (candidateId) =>
    (await request('/calendar/candidates')).find(
      (item) => item.candidateId === candidateId
    ),
  blockOf: (fresh) => takeoverBlock(fresh, lastAvailability),
  showError: showInlineError
};
const handOffCandidate = createBookingHandoff(handoff);
const takeOverCandidate = createTakeoverHandoff(handoff);

/**
 * 建一份新的畫面（尚未放進頁面）。資料讀完、內容填好後才一次換掉舊畫面，
 * 所以重繪時頁面不會先塌成空骨架，捲動位置也不必靠瀏覽器的捲動錨定。
 * review：同步摘要與待審清單；maintainer：日曆來源與合成預約工具
 * （MAINTAINER-ROLE-2026-12-15）；denied：非維護者開了維護者頁。
 */
function applicationShell({ view, denied, showMaintainerLink }) {
  const template = document.createElement('div');
  const maintainerPage = view === 'maintainer';
  const pageLink = maintainerPage
    ? `<a class="cp-button${denied ? ' cp-button-primary' : ''}" href="${REVIEW_HREF}" data-back-to-review>回到日曆審核</a>`
    : showMaintainerLink
      ? `<a class="cp-button" href="${MAINTAINER_HREF}" data-maintainer-link>維護者工具</a>`
      : '';
  const reviewPage = view === 'review' && !denied;
  const syncDetails =
    '<details class="cp-sync" data-sync-details><summary data-sync-summary></summary><div class="cp-status" data-status-grid></div></details>';
  const chips = Object.keys(FILTERS)
    .map(
      (value) =>
        `<button class="cp-chip" type="button" data-filter="${value}" aria-pressed="${value === 'all'}"></button>`
    )
    .join('');
  const reviewBody = `<section class="cp-undelivered" data-undelivered hidden></section><section class="cp-review"><h2 class="cp-sr-heading" id="cp-candidates-heading" tabindex="-1" data-candidates-heading>待確認的 Google 日曆變更</h2><div class="cp-chips" role="group" aria-label="看哪一類" data-candidate-filter data-value="all">${chips}</div><p class="cp-status-line" role="status" data-status-line></p><p class="cp-lead" data-lead></p><ul class="cp-list" data-candidates></ul></section>`;
  // 待審清單排在最前面：手機上先看到要決定的那一筆（A1）。
  template.innerHTML = assertRenderable(`
    <div class="cp-shell"${reviewPage ? ' data-view="review"' : ''}>
      <a class="skip-link" href="#cp-main">跳至主要內容</a>
      <header class="cp-topbar">
        <div class="cp-brand"><img src="/assets/brand-mark.webp" alt="" /><div><strong>一森渼診所</strong><span>日曆同步測試</span></div></div>
        <div class="cp-actions"><span class="cp-badge">測試資料</span>${pageLink}${BACK_TO_WORKBENCH}<button class="cp-button" data-logout>登出</button></div>
      </header>
      <main class="cp-grid" id="cp-main">
        ${
          reviewPage
            ? `<section class="cp-head"><div class="cp-row"><h1>${pageHeading(view)}</h1><div class="cp-reread"><span class="cp-read" data-read-at></span><button class="cp-button" type="button" data-refresh>重新讀取</button></div></div><div class="cp-syncbox" data-sync-box>${syncDetails}</div></section>`
            : `<section class="cp-card cp-overview"><div class="cp-row"><div><h1>${pageHeading(view)}</h1></div><p class="cp-alert">不得輸入真實資料</p></div>${denied ? `<p class="cp-alert" data-tone="error" role="alert" data-maintainer-denied>${MAINTAINER_DENIED}</p>` : syncDetails}${maintainerPage ? '<p class="cp-status-line" role="status" data-status-line></p>' : ''}</section>`
        }
        ${reviewPage ? reviewBody : ''}
      </main>
      ${reviewPage ? '<dialog class="cp-dialog" data-correction-dialog aria-label="補上資料"></dialog>' : ''}
    </div>`);
  const shell = template.firstElementChild;
  activateFormPlaceholders(shell);
  return shell;
}

function pageHeading(view) {
  return view === 'maintainer' ? '維護者工具' : '日曆和診所不一樣的';
}

function empty(list, text) {
  const item = document.createElement('li');
  item.className = 'cp-empty';
  item.textContent = text;
  list.append(item);
}

/** 第幾次重畫。讀取期間又重畫或登出，先前那一次就不畫，不會蓋掉後來的畫面。 */
let renderCount = 0;
/** 按了登出：結果不是整頁重載就是鎖定，之後任何還在途中的動作都不可把審核頁畫回來。 */
let leaving = false;
/** 上次讀到的未送達清單：處理一筆後的重畫沿用它，不必每次都等。 */
let unsent;
/** 上次讀到的待人處理接手與已被占用的時段：卡片判斷能不能新增時用。 */
let takeoverNotices;
let lastAvailability;

/**
 * 讀完資料才換掉畫面；讀取失敗時丟出錯誤，舊畫面原樣保留。狀態列
 * （[data-status-line]）是同一個節點，換畫面時搬進新畫面，報讀器不會失去它。
 * 回傳 false：讀取期間畫面已經換過或已登出，這一次沒有畫。
 */
async function renderApplication({ rereadUnsent = false } = {}) {
  if (leaving) return false;
  const turn = ++renderCount;
  const plan = planCalendarScreen({
    search: location.search,
    role: calendarPilotVerifiedActor()?.actorRole
  });
  if (root.querySelector(':scope > .cp-shell') === null)
    bootStatusView('正在讀取日曆資料…');
  let denied = plan.denied;
  let data = new Map();
  // 和其他資料同時讀、一起畫：清單排在最上面，晚到會把要按的卡片往下推。
  const reading =
    plan.showDeliveryFailures && (rereadUnsent || unsent === undefined)
      ? readDeliveryFailures()
      : undefined;
  const readingNotices = plan.showTakeoverNotices
    ? readTakeoverNotices()
    : undefined;
  if (!denied) {
    try {
      data = new Map(
        await Promise.all(
          plan.requests.map(async (path) => [
            path,
            await request(path).catch((error) => {
              // 到期或這個環境沒有測試名單：清單照畫，用得到它的按鈕另外停用。
              if (error.status === 503 && OPTIONAL_READS.includes(path))
                return undefined;
              throw error;
            })
          ])
        )
      );
    } catch (error) {
      // 維護者頁的讀取被伺服器拒絕：和非維護者一樣只顯示說明，不當成登入失效。
      if (plan.view !== 'maintainer' || error?.status !== 403) throw error;
      denied = true;
    }
  }
  // 主要資料到了就最多再等兩秒：卡住時當成讀不到，給「再試一次」。
  const readingBookings = readBookings(data.get('/calendar/candidates') ?? []);
  const answer = reading === undefined ? unsent : await within(2_000, reading);
  const notices =
    readingNotices === undefined ? null : await within(2_000, readingNotices);
  await within(2_000, readingBookings);
  const noticeError = await loadNoticeView(answer, notices);
  // 先確認還是最新一次才記下來：較早的讀取不可把舊清單寫回去。
  if (leaving || turn !== renderCount) return false;
  unsent = answer;
  takeoverNotices = notices;
  currentView = plan.view;
  const sync = data.get('/calendar/status');
  const sources = data.get('/calendar/sources') ?? [];
  const candidates = (data.get('/calendar/candidates') ?? []).map((item) =>
    shownCandidate(item, bookings.get(item.appointmentId))
  );
  const availability = data.get('/calendar/availability');
  lastAvailability = availability;
  const appointments = data.get('/calendar/synthetic-appointments') ?? [];
  const patients = data.get('/calendar/synthetic-patients') ?? [];
  const shell = applicationShell({
    view: plan.view,
    denied,
    showMaintainerLink: plan.showMaintainerLink
  });
  shell.querySelector('[data-logout]').addEventListener('click', async () => {
    if (logoutBusy) return;
    logoutBusy = true;
    leaving = true;
    const control = root.querySelector('[data-logout]');
    if (control !== null) control.disabled = true;
    try {
      await teardownCalendarPilotSessions({
        deleteServerSession: () =>
          request('/calendar-session', { method: 'DELETE' }),
        signOut: () => signOutCalendarPilotFirebase(),
        storage: sessionStorage
      });
      csrfToken = undefined;
      location.reload();
    } catch {
      csrfToken = undefined;
      showLogoutLocked();
    } finally {
      logoutBusy = false;
      if (control !== null) control.disabled = false;
    }
  });
  // 分頁標題跟著畫面標題，不沿用工作臺的 <title>；交回工作臺時還原。
  workbenchTitle ??= document.title;
  document.title = `${pageHeading(plan.view)}｜一森渼診所`;
  // 跳到主要內容：不改網址 hash（工作臺會聽 hashchange），只暫時讓 main 可聚焦。
  shell.querySelector('.skip-link').addEventListener('click', (event) => {
    event.preventDefault();
    const main = root.querySelector('#cp-main');
    main.tabIndex = -1;
    main.addEventListener('blur', () => main.removeAttribute('tabindex'), {
      once: true
    });
    main.focus({ preventScroll: true });
  });
  const reviewPage = plan.view === 'review' && !denied;
  if (sync !== undefined) {
    // 手機上同步指標收成一行摘要（點開看時間），桌機預設展開。
    const stale = staleSyncNotice(sync);
    // 停了就不能再寫「同步正常」：伺服器的 health 只有下一次同步才會改。
    const health =
      stale !== '' && sync.lastSuccessfulSyncAt
        ? '已停止'
        : (HEALTH_LABELS[sync.health] ?? '未知');
    shell.querySelector('[data-sync-summary]').textContent = reviewPage
      ? '日曆連線狀況'
      : `同步${health.replace(/^同步/, '')}・待確認 ${sync.pendingCandidateCount}・兩邊都改過 ${sync.conflictCount}`;
    const statusGrid = shell.querySelector('[data-status-grid]');
    for (const [label, value] of syncMetrics(sync, health)) {
      const metric = document.createElement('div');
      metric.className = 'cp-metric';
      const labelNode = document.createElement('span');
      labelNode.className = 'cp-nowrap';
      labelNode.textContent = label;
      const valueNode = document.createElement('strong');
      valueNode.append(...whenSpans(value));
      metric.append(labelNode, ' ', valueNode);
      statusGrid.append(metric);
    }
    const attention =
      stale ||
      (sync.health === 'expired'
        ? '日曆同步已到期，請找主管。'
        : reviewPage && sync.health === 'degraded'
          ? `同步${health}。`
          : '');
    const details = shell.querySelector('[data-sync-details]');
    if (attention !== '') {
      const notice = document.createElement('p');
      notice.className = 'cp-alert';
      notice.dataset.syncNotice = '';
      if (stale !== '') notice.dataset.staleSync = '';
      notice.textContent = attention;
      if (reviewPage) details.before(notice);
      else details.after(notice);
    } else if (reviewPage)
      shell
        .querySelector('#cp-main')
        .append(shell.querySelector('[data-sync-box]'));
  }
  if (reviewPage) {
    shell.querySelector('[data-read-at]').textContent =
      `${taipeiClock(new Date().toISOString())} 讀取過`;
    const lead = shell.querySelector('[data-lead]');
    if (candidates.length > 0)
      lead.textContent = `${candidates.length} 筆要確認。確認之前，診所的預約不會變，但 Google 上已經是新的。`;
    else {
      lead.textContent = sync === undefined ? '' : emptyListText(sync);
      const clear = sync !== undefined && allClear(sync);
      lead.toggleAttribute('data-clear', clear);
      if (clear) {
        // 都處理完：只留一個標題，焦點也回到它。還有沒送到或要看一下的（或這個角色
        // 讀不到有沒有）就不說「都一致」。
        const heading = shell.querySelector('h1');
        heading.textContent =
          unsent?.items.length === 0 && takeoverNotices?.items.length === 0
            ? '日曆和診所都一致了'
            : '日曆的變更都處理完了';
        document.title = `${heading.textContent}｜一森渼診所`;
        candidatesHeading(shell).remove();
        heading.dataset.candidatesHeading = '';
        heading.tabIndex = -1;
      }
    }
    const candidateList = shell.querySelector('[data-candidates]');
    for (const candidate of candidates)
      candidateList.append(
        candidateItem(candidate, {
          patients,
          availability,
          expiresAt: sync.expiresAt,
          expired: sync.health === 'expired'
        })
      );
    const incomplete = incompleteListNotice(sync, candidates);
    if (incomplete !== '') {
      const notice = document.createElement('p');
      notice.className = 'cp-alert';
      notice.dataset.incompleteList = '';
      notice.textContent = incomplete;
      candidateList.before(notice);
    }
    const filterBox = /** @type {HTMLElement} */ (
      shell.querySelector('[data-candidate-filter]')
    );
    const chips = [...filterBox.querySelectorAll('button')];
    // 沒有要確認的：四顆「0」沒有用處，上面那句話已經說完。
    filterBox.hidden = candidates.length === 0;
    const countOf = (value) =>
      value === 'all'
        ? candidates.length
        : candidates.filter((item) => candidateGroup(item) === value).length;
    for (const chip of chips)
      chip.textContent = `${FILTERS[chip.dataset.filter]} ${countOf(chip.dataset.filter)}`;
    // 篩選筆數寫在狀態列（role=status）：看得到，報讀器也會唸。
    // 第一次同步完成前不寫「共 0 筆」。
    const countFiltered = (visible) =>
      filterBox.dataset.value === 'all'
        ? candidates.length === 0 &&
          !sync.lastSuccessfulSyncAt &&
          staleSyncNotice(sync) !== ''
          ? ''
          : `共 ${candidates.length} 筆${oldestWait(candidates)}`
        : `${FILTERS[filterBox.dataset.value]} ${visible} 筆，全部 ${candidates.length} 筆`;
    filterSummary = countFiltered(candidates.length);
    shell
      .querySelector('[data-refresh]')
      .addEventListener('click', (event) => refreshAll(event.currentTarget));
    filterBox.addEventListener('click', (event) => {
      const chip = /** @type {HTMLElement} */ (event.target).closest('button');
      if (chip === null || chip.dataset.filter === filterBox.dataset.value)
        return;
      filterBox.dataset.value = chip.dataset.filter;
      filterBox.dispatchEvent(new Event('change'));
    });
    filterBox.addEventListener('change', () => {
      const value = filterBox.dataset.value;
      for (const chip of chips)
        chip.setAttribute(
          'aria-pressed',
          String(chip.dataset.filter === value)
        );
      let visible = 0;
      for (const item of /** @type {NodeListOf<HTMLElement>} */ (
        candidateList.querySelectorAll('[data-candidate-group]')
      )) {
        item.hidden = value !== 'all' && item.dataset.candidateGroup !== value;
        if (!item.hidden) visible += 1;
      }
      let filteredEmpty = candidateList.querySelector('[data-filtered-empty]');
      if (visible === 0 && candidates.length > 0) {
        if (filteredEmpty === null) {
          filteredEmpty = document.createElement('li');
          filteredEmpty.className = 'cp-empty';
          filteredEmpty.dataset.filteredEmpty = '';
          filteredEmpty.textContent = '這一類目前沒有要確認的。';
          candidateList.append(filteredEmpty);
        }
      } else filteredEmpty?.remove();
      statusMessage = null;
      filterSummary = countFiltered(visible);
      paintStatus();
    });
  }
  if (plan.view === 'maintainer' && !denied) {
    try {
      (await loadTools()).mountMaintainer(shell, {
        sources,
        appointments,
        availability,
        patients,
        sync
      });
    } catch (error) {
      showToolsLoadFailure(shell.querySelector('#cp-main'), error);
    }
  }

  if (reviewPage) {
    const undelivered = /** @type {HTMLElement} */ (
      shell.querySelector('[data-undelivered]')
    );
    showNotices(undelivered, noticeError);
    if (undelivered.hidden) undelivered.remove();
  }

  const previous = root.querySelector(':scope > .cp-shell');
  if (plan.view !== 'review') filterSummary = '';
  statusMessage = null;
  const details = shell.querySelector('[data-sync-details]');
  if (details !== null)
    details.open =
      previous?.querySelector('[data-sync-details]')?.open ??
      (!reviewPage && !window.matchMedia('(max-width: 48rem)').matches);
  if (previous === null) {
    root.replaceChildren(shell);
    paintStatus();
    return true;
  }
  // 保留員工選好的候選類型，清單才不會在決定後突然變長、跳到別處。
  const filterValue = previous.querySelector('[data-candidate-filter]')?.dataset
    .value;
  // 別張卡還沒解決的失敗說明跟著搬過去；員工自己按「重新讀取」才清掉。
  if (!rereadUnsent)
    for (const note of previous.querySelectorAll(
      '[data-candidate-id] > [data-inline-error]'
    )) {
      const { candidateId, version } = note.parentElement.dataset;
      shell
        .querySelector(
          `[data-candidate-id="${CSS.escape(candidateId)}"][data-version="${version}"]`
        )
        ?.append(note);
    }
  // 先換畫面再搬狀態列：從還在頁面上的舊畫面抽走它，上方內容會先少一行，
  // Chromium 的捲動錨定就把整頁往上捲，決定後下一張卡跟著偏移。
  const line = previous.querySelector('[data-status-line]');
  previous.replaceWith(shell);
  if (line !== null)
    shell.querySelector('[data-status-line]')?.replaceWith(line);
  const filter = shell.querySelector('[data-candidate-filter]');
  if (filter !== null && filterValue !== undefined && filterValue !== 'all') {
    filter.dataset.value = filterValue;
    filter.dispatchEvent(new Event('change'));
  }
  paintStatus();
  return true;
}

/**
 * 還沒送到 Google 日曆的預約。讀取失敗只影響這一塊：一行訊息加重試，
 * 審核頁照常使用。姓名只用 textContent 放進畫面，不進網址、log 或屬性。
 */
const readDeliveryFailures = () =>
  request('/appointments/calendar-delivery-failures').then(
    // request 把讀到一半或不是 JSON 的回應當成 {}：一樣是讀不到。
    (body) => (Array.isArray(body?.items) ? body : null),
    () => null
  );

/**
 * 要人看一下的接手（預約是對的，日曆上那一格要自己處理）。讀不到就當作沒有：
 * 這一塊只是提醒，不能拖住審核頁。
 */
const readTakeoverNotices = () =>
  request('/appointments/calendar-takeover-notices').then(
    (body) => (Array.isArray(body?.items) ? body : null),
    () => null
  );

/**
 * 清單沒說的（診所這筆是不是已到診、清單沒帶到的時間）向既有的單筆預約讀。
 * 讀不到就照常給兩顆按鈕，伺服器仍會擋下不能改的。
 * 讀到的留到按「重新讀取」、那一筆剛處理過，或從工作臺回來：伺服器限制每人
 * 每分鐘的讀取次數，不能每處理一筆就把整張清單的預約全部重讀。
 */
let bookings = new Map();
/** 忘掉剛處理過的那一筆。換一個新的 Map，還在路上的舊回應寫不進來。 */
const forgetBooking = ({ appointmentId }) => {
  bookings = new Map(bookings);
  bookings.delete(appointmentId);
};
const readBookings = (candidates, known = bookings) =>
  Promise.all(
    candidates
      .filter((item) => needsBooking(item) && !known.has(item.appointmentId))
      .map(({ appointmentId }) =>
        request(`/bookings/${encodeURIComponent(appointmentId)}`).then(
          (booking) => known.set(appointmentId, booking),
          () => {}
        )
      )
  );

/** 最多等這麼久，逾時當成讀不到（null）。 */
const within = (ms, reading) =>
  Promise.race([
    reading,
    new Promise((resolve) => setTimeout(resolve, ms, null))
  ]);

let noticeView;
/** 有東西要列才載入那一區的畫面檔；載不到就回傳錯誤，寫在那一區，其他照常。 */
async function loadNoticeView(...lists) {
  if (lists.every((list) => (list?.items ?? []).length === 0)) return undefined;
  try {
    noticeView ??= await import('../public/modules/calendar-notices.js');
    return undefined;
  } catch {
    return new Error(TOOLS_FAILED);
  }
}

/** 還沒送到的與要看一下的畫在同一區；都沒有就整區不顯示。 */
function showNotices(section, loadError) {
  section.replaceChildren();
  if (unsent === null) {
    const note = document.createElement('p');
    note.className = 'cp-alert';
    note.dataset.tone = 'error';
    note.setAttribute('role', 'status');
    note.append('還沒送到 Google 日曆的預約目前讀不到。 ');
    const retry = document.createElement('button');
    retry.className = 'cp-button';
    retry.type = 'button';
    retry.textContent = '再試一次';
    retry.addEventListener('click', async () => {
      const release = lockButton(retry, '正在讀取…');
      if (release === undefined) return;
      const answer = await within(5_000, readDeliveryFailures());
      const failed = await loadNoticeView(answer, takeoverNotices);
      // 等的時候整頁已經重畫：這個答案比較舊，不用。
      if (!section.isConnected) return;
      unsent = answer;
      // 重畫會拿掉剛按的按鈕：焦點放回新的按鈕，或清單的標題。
      showNotices(section, failed);
      (section.querySelector('button, h2') ?? candidatesHeading())?.focus();
    });
    note.append(retry);
    section.append(note);
  }
  if (loadError !== undefined) showToolsLoadFailure(section, loadError);
  else
    noticeView?.drawNotices(
      section,
      { unsent, takeovers: takeoverNotices },
      {
        announce,
        displayTime,
        lockButton,
        request,
        showInlineError,
        fallbackFocus: candidatesHeading,
        onAcknowledged: (appointmentId) => {
          takeoverNotices.items = takeoverNotices.items.filter(
            (item) => item.appointmentId !== appointmentId
          );
        }
      }
    );
  section.hidden = section.childElementCount === 0;
}

const candidatesHeading = (scope = root) =>
  scope.querySelector('[data-candidates-heading]');

/** 重新整理：重讀同步狀態與清單；401／403 回登入，其他失敗留在按鈕旁。 */
async function refreshAll(button) {
  const id = button.closest('li')?.dataset.candidateId;
  const release = lockButton(button, '正在讀取…');
  if (release === undefined) return;
  bookings = new Map();
  try {
    if (!(await renderApplication({ rereadUnsent: true }))) {
      release();
      return;
    }
  } catch (error) {
    release();
    if (!isRecoverableLoadError(error)) {
      location.reload();
      return;
    }
    showInlineError(button.parentElement, error);
    button.focus();
    return;
  }
  // 先顯示訊息再移焦點：焦點落在訊息底下時才會被讓開。
  announce('已讀取最新的清單。');
  // 從卡片按的留在那張卡，不跳回頁面最上面。
  (
    candidateCard(id)?.querySelector('.cp-actions button') ??
    root.querySelector('[data-refresh]')
  )?.focus();
}

async function handoffToStaffWorkbench() {
  const verified =
    calendarPilotVerifiedActor() ??
    (await verifyCalendarPilotClientSession(auth.currentUser?.uid));
  if (
    !verified ||
    (auth.currentUser?.uid !== undefined &&
      verified.actorId !== auth.currentUser.uid) ||
    isCalendarPilotLogoutInProgress(sessionStorage)
  ) {
    throw new Error('沒有登入成功，請再登入一次。');
  }
  document.documentElement.classList.remove('calendar-pilot-active');
  document.documentElement.classList.add('synthetic-workbench-ready');
  if (workbenchTitle !== undefined) document.title = workbenchTitle;
  root?.remove();
}

void bootCalendarPilot({
  initializeAuth: (config) =>
    (auth = getAuth(calendarPilotFirebaseApp(config))),
  mountRoot: () => {
    root = document.createElement('div');
    root.className = 'calendar-pilot-root';
    root.addEventListener('focusin', keepFocusClearOfStatus);
    document.body.append(root);
  },
  setCsrfToken: (value) => {
    csrfToken = value;
  },
  registerReauthBridge: () =>
    registerCalendarPilotReauthenticationBridge({
      target: window,
      getFreshIdToken: freshIdToken
    }),
  bootStatusView,
  showLogin,
  showLoadError,
  showLogoutLocked: () => showLogoutLocked(),
  renderApplication,
  handoffToStaffWorkbench,
  awaitFirstAuthState: (currentAuth) =>
    firstAuthStateChanged((callback) =>
      onAuthStateChanged(currentAuth, callback)
    ),
  completeGoogleSignIn
}).catch(() => {
  root?.remove();
  showBootFailure();
});
