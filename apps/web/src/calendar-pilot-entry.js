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
// The exact vendored files, not the domain barrel: the barrel's side effects
// would pull unrelated domain modules into this deferred bundle.
import { CALENDAR_PILOT_SCHEDULE } from '../public/vendor/domain/calendar-sync.js';
import { planSlots } from '../public/vendor/domain/schedule.js';
import {
  firstAuthStateChanged,
  resolveBootUser
} from '../public/modules/pilot-auth-state.js';
import {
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
  WRONG_ACCOUNT_MESSAGE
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
  isLocked,
  lockButton
} from './calendar-pilot-actions.js';
import {
  candidateDetail,
  candidateGroup,
  candidateHeadline,
  candidateSubject,
  compareRows,
  displayTime,
  fillSlotPicker,
  outcomeMessage,
  patientLabel,
  rangeParts,
  readableLabel,
  renderComparison,
  sourceLabels,
  emptyListText,
  incompleteListNotice,
  oldestWait,
  staleSyncNotice,
  syncMetrics,
  taipeiClock,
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

/** 錯誤留在發生的那張卡片或表單裡，直到下一次結果；不用會自己消失的提示。 */
function showInlineError(container, error) {
  let node = container.querySelector(':scope > [data-inline-error]');
  if (node === null) {
    node = document.createElement('p');
    node.className = 'cp-alert';
    node.dataset.tone = 'error';
    node.dataset.inlineError = '';
    node.setAttribute('role', 'alert');
    container.append(node);
  }
  node.textContent =
    typeof error === 'string'
      ? error
      : currentView === 'maintainer' && error?.status === 403
        ? MAINTAINER_DENIED
        : (error?.message ?? GENERIC_ERROR_MESSAGE);
  return node;
}

/**
 * 不可復原的動作先問一次：寫出對象與後果，預設焦點在「返回，不處理」。
 * 回傳 true 才送出；關閉後焦點回到原按鈕。
 */
function confirmAction({ title, detail, confirmLabel }, opener) {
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
    go.className = 'cp-button cp-button-danger';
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

function announce(text, tone = 'info', near) {
  statusMessage = { text, tone };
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

function taipeiLocalValue(iso) {
  if (iso === null || Number.isNaN(Date.parse(iso))) return '';
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en', {
      timeZone: 'Asia/Taipei',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    })
      .formatToParts(new Date(iso))
      .map((part) => [part.type, part.value])
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

function taipeiToday() {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());
  const value = Object.fromEntries(
    parts.map((part) => [part.type, part.value])
  );
  return `${value.year}-${value.month}-${value.day}`;
}

function availableAppointmentSlots(availability, bookingKind, expiresAt) {
  const now = Date.now();
  const expiry = Date.parse(expiresAt);
  return planSlots(CALENDAR_PILOT_SCHEDULE, [], {
    startDate: taipeiToday(),
    dayCount: 60
  }).filter((slot) => {
    if (
      slot.kind !== bookingKind ||
      Date.parse(slot.startsAt) <= now ||
      Date.parse(slot.startsAt) >= expiry
    )
      return false;
    const slotEnd = Date.parse(slot.startsAt) + 30 * 60_000;
    return !availability.blocks.some((block) => {
      const sameCapacityLine =
        block.kind === 'busy' ||
        block.bookingKind === null ||
        block.bookingKind === bookingKind;
      return (
        sameCapacityLine &&
        Date.parse(block.startsAt) < slotEnd &&
        Date.parse(block.endsAt) > Date.parse(slot.startsAt)
      );
    });
  });
}

function renderSlotOptions(
  form,
  availability,
  bookingKind,
  expiresAt,
  preferredIso
) {
  fillSlotPicker(
    form.querySelector('[data-slot-day]'),
    form.querySelector('[name="startsAt"]'),
    availableAppointmentSlots(availability, bookingKind, expiresAt),
    preferredIso
  );
}

function promptTotp({ enrollmentKey } = {}) {
  return new Promise((resolve) => {
    const region = root.querySelector('[data-otp-region]');
    region.hidden = false;
    region.innerHTML = assertRenderable(`
      <div class="cp-otp">
        <h2>${enrollmentKey ? '設定驗證器' : '輸入動態驗證碼'}</h2>
        ${enrollmentKey ? `<p>請在驗證器 App 新增下列金鑰；金鑰只顯示這一次。</p><code class="cp-secret">${escapeHtml(enrollmentKey)}</code>` : ''}
        ${totpHelp}
        <div data-client-form data-otp-form class="cp-form">
          <label class="cp-full">6 位數驗證碼<input name="code" inputmode="numeric" autocomplete="one-time-code" aria-describedby="cp-otp-error" required /></label>
          <p class="cp-alert cp-full" data-tone="error" role="alert" id="cp-otp-error" data-otp-error hidden></p>
          <button class="cp-button cp-button-primary cp-full" type="submit">驗證並繼續</button>
        </div>
      </div>`);
    activateFormPlaceholders(region);
    const form = region.querySelector('[data-otp-form]');
    // 負責人要求（F-W12-07）：進到驗證碼這一步就能直接輸入。
    region.querySelector('[name="code"]')?.focus();
    const onSubmit = (event) => {
      event.preventDefault();
      const code = normalizeTotpCode(
        new FormData(event.currentTarget).get('code')
      );
      if (code === undefined) {
        const error = region.querySelector('[data-otp-error]');
        const input = region.querySelector('[name="code"]');
        if (error !== null) {
          error.textContent = '請輸入 6 位數字驗證碼。';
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
    mfa: async (error) => {
      const resolver = getMultiFactorResolver(auth, error);
      const hint = resolver.hints.find(
        (item) => item.factorId === TotpMultiFactorGenerator.FACTOR_ID
      );
      if (!hint) throw new Error('此帳號沒有設定動態驗證碼', { cause: error });
      // 輸錯時沿用同一個 resolver 在框內重試，最多三次。
      return promptReauthTotp({
        verify: async (code) => {
          const result = await resolver.resolveSignIn(
            TotpMultiFactorGenerator.assertionForSignIn(hint.uid, code)
          );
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

function bootStatusView(message) {
  root.innerHTML = assertRenderable(`
    <main class="cp-login" aria-labelledby="cp-boot-heading">
      <section class="cp-login-card">
        <h1 id="cp-boot-heading">日曆同步</h1>
        <p data-login-status role="status" aria-live="polite">${escapeHtml(message)}</p>
        <div data-otp-region hidden></div>
      </section>
    </main>`);
}

function loginView() {
  // 同一張登入卡也用在工作臺：只有日曆審核的入口（?calendarPilot=1）才寫日曆。
  const calendarReview =
    new URLSearchParams(location.search).get('calendarPilot') === '1';
  root.innerHTML = assertRenderable(`
    <main class="cp-login" aria-labelledby="cp-login-heading">
      <section class="cp-login-card">
        <img src="/assets/brand-mark.webp" alt="" width="57" height="80" />
        <h1 id="cp-login-heading">${calendarReview ? '日曆審核登入' : '員工登入'}</h1>
        <p>日曆同步測試，只使用測試資料。只有已核准的 Google 帳號可以登入，登入時需要手機驗證器的驗證碼。</p>
        <p class="cp-alert">禁止輸入姓名、電話、病歷或任何正式日曆資料。</p>
        <button class="cp-button cp-button-primary" data-google-login type="button">使用 Google 帳號登入</button>
        <p data-login-status role="status" aria-live="polite"></p>
        <div data-otp-region hidden></div>
      </section>
    </main>`);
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
          '登入服務暫時無法連線，請重新整理後再試；若持續發生請通知管理者。';
      }
    });
}

/** 讀取失敗（不是 401）時保留登入狀態，就地說明並提供重新讀取。 */
function showLoadError(
  error,
  { lead = '目前無法讀取日曆資料。', retry = renderApplication } = {}
) {
  root.innerHTML = assertRenderable(`
    <main class="cp-login" aria-labelledby="cp-load-heading">
      <section class="cp-login-card">
        <h1 id="cp-load-heading">日曆同步</h1>
        <p class="cp-alert" data-tone="error" role="alert" data-load-error></p>
        <button class="cp-button cp-button-primary" data-reload type="button">重新讀取</button>
      </section>
    </main>`);
  root.querySelector('[data-load-error]').textContent =
    `${lead}${error?.code === 'NETWORK_ERROR' ? NETWORK_ERROR_MESSAGE : '請稍後按「重新讀取」；若持續發生請通知管理者。'}`;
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
function showLogoutLocked(
  message = '上次登出沒有完成，日曆畫面已鎖定。請按「重試登出」完成登出。'
) {
  root.innerHTML = assertRenderable(`
    <main class="cp-login" aria-labelledby="cp-logout-heading">
      <section class="cp-login-card">
        <h1 id="cp-logout-heading">登出未完成</h1>
        <p data-login-status role="status" aria-live="polite">${escapeHtml(message)}</p>
        <button class="cp-button cp-button-primary" data-retry-logout type="button">重試登出</button>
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
        '還是無法完成登出。請確認網路後再按一次「重試登出」；若持續發生請通知管理者。';
      button.focus();
    }
  });
}

function sourceItem(source, label) {
  const item = document.createElement('li');
  item.className = 'cp-list-item';
  item.innerHTML = assertRenderable(
    `<div class="cp-row"><div><strong></strong><p class="cp-subtle"></p></div><div class="cp-actions"></div></div>`
  );
  item.querySelector('strong').textContent = label;
  item.querySelector('p').textContent = source.active
    ? '目前使用中的來源'
    : source.previous
      ? '上一個來源・可驗證後回滾'
      : '備用來源';
  if (!source.active) {
    const button = document.createElement('button');
    button.className = 'cp-button';
    button.textContent = source.previous ? '驗證並回滾' : '驗證並切換';
    button.addEventListener('click', () => switchSource(source, button));
    item.querySelector('.cp-actions').append(button);
  }
  return item;
}

async function waitForPreflight(preflightId) {
  for (let attempt = 0; attempt < 220; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const result = await request(`/calendar/sources/preflights/${preflightId}`);
    if (result.status !== 'queued') return result;
  }
  throw new Error('日曆驗證仍在排程中，請稍後再試。');
}

async function switchSource(source, button) {
  button.disabled = true;
  try {
    announce('正在驗證日曆讀寫權限與格式…');
    const preflight = await request(
      `/calendar/sources/${source.sourceId}/preflight`,
      {
        method: 'POST',
        body: JSON.stringify({
          idempotencyKey: idempotency('preflight'),
          expectedVersion: source.version
        })
      }
    );
    const verified = await waitForPreflight(preflight.preflightId);
    if (verified.status !== 'passed') throw new Error('新日曆未通過讀寫驗證。');
    const path = source.previous
      ? '/calendar/sources/rollback'
      : `/calendar/sources/${source.sourceId}/activate`;
    await request(path, {
      method: 'POST',
      body: JSON.stringify({
        idempotencyKey: idempotency(source.previous ? 'rollback' : 'activate'),
        expectedVersion: source.version,
        preflightId: verified.preflightId
      })
    });
    await renderApplication();
    announce(
      source.previous ? '已回滾到上一個日曆。' : '已切換日曆來源。',
      'info',
      root.querySelector('[data-sources]')?.previousElementSibling
    );
  } catch (error) {
    showInlineError(button.closest('li'), error);
  } finally {
    button.disabled = false;
  }
}

const FIELD_LABELS = Object.freeze({
  startsAt: '開始時間',
  endsAt: '結束時間',
  operationalStatus: '預約狀態'
});

const HEALTH_LABELS = Object.freeze({
  idle: '待命',
  syncing: '同步中',
  healthy: '正常',
  degraded: '異常，請通知管理者',
  expired: '測試已結束'
});

const VALIDATION_LABELS = Object.freeze({
  title_missing: '缺少標題',
  title_format_invalid: '標題不符合統一格式',
  patient_code_unknown: '合成患者代碼不存在',
  time_missing: '缺少開始或結束時間',
  time_invalid: '開始與結束時間無效',
  appointment_all_day: '預約不能設為整天',
  appointment_duration_invalid: '預約必須為 30 分鐘',
  appointment_off_grid: '預約不在合法格線上',
  appointment_outside_hours: '預約不在開放時段內',
  busy_reason_unknown: '忙碌原因不在允許清單'
});

const UNDOABLE = '送出後無法復原。';

/** 一顆決定按鈕：有 detail 就先確認，確認框標題與按鈕都用同一個後果文字。 */
function decision(action, label, done, detail) {
  return {
    action,
    label,
    done,
    primary: action === 'accept',
    pending: action === 'accept' ? '正在核准…' : '正在送出…',
    confirm: detail && {
      title: `${label}？`,
      detail: detail + UNDOABLE,
      confirmLabel: label
    }
  };
}

/** 依候選種類寫出每顆按鈕的後果、處理中文字、完成訊息與確認內容。 */
function candidateDecisions(candidate) {
  const subject = candidateSubject(candidate);
  const name = subject.who;
  const google =
    candidate.startsAt === null ? '' : ` ${displayTime(candidate.startsAt)}`;
  const clinic =
    candidate.before === null
      ? ''
      : ` ${displayTime(candidate.before.startsAt)}`;
  const deleted = candidate.kind === 'cancel_appointment';
  const keepClinic = deleted
    ? decision(
        'reject',
        '保留診所預約',
        '已保留診所預約，Google 日曆會重新建立這筆事件。',
        `${subject.booking}維持不變；Google 日曆會重新建立被刪除的事件。`
      )
    : decision(
        'reject',
        '保留診所的時間',
        '已保留診所的時間，Google 日曆會改回原時間。',
        `${name}維持診所的${clinic || '版本'}；Google 日曆上的${google || '變更'}會被改回。`
      );
  if (candidate.kind === 'unmatched' || candidate.status === 'unmatched')
    return [
      candidate.suggestedPatientId
        ? decision('reject', '標記已處理', '已標記為已處理。')
        : decision(
            'reject',
            '移出待審清單',
            '已移出待審清單。',
            `Google 日曆上的${name}不會對應到任何預約，也不會寫入診所資料。`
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
          '已採用 Google 的版本。',
          google && clinic
            ? `${name}將以 Google 的${google}取代診所的${clinic}。`
            : `${name}將以 Google 日曆的版本取代診所資料。`
        ),
        extra: { resolution: 'google' }
      }
    ];
  }
  const reject = (label) =>
    decision(
      'reject',
      label,
      '已保留診所資料，這筆 Google 變更不會寫入。',
      `Google 日曆上的${name}${google}不會寫入診所資料。`
    );
  if (candidate.kind === 'invalid_format') return [reject('不採用這筆事件')];
  if (candidate.kind === 'update_appointment')
    return [
      decision(
        'accept',
        '採用 Google 的時間',
        '已採用 Google 的時間，預約已改期。'
      ),
      keepClinic
    ];
  if (deleted)
    return [
      decision(
        'accept',
        '確認取消診所預約',
        '診所預約已取消。',
        `${subject.booking}${clinic}會被取消，時段會釋出。`
      ),
      keepClinic
    ];
  const [acceptLabel, rejectLabel] = {
    create_appointment: ['新增這筆預約', '不新增預約'],
    create_block: ['新增忙碌時段', '不新增忙碌'],
    update_block: ['採用 Google 的忙碌時間', '保留原忙碌時間'],
    release_block: ['解除忙碌時段', '保留忙碌時段']
  }[candidate.kind] ?? ['核准', '拒絕'];
  const done =
    candidate.kind === 'release_block'
      ? '已解除，這段時間又可以預約了。'
      : candidate.kind === 'create_block' || candidate.kind === 'update_block'
        ? `已${acceptLabel}，客人不能再預約這段時間。`
        : `已${acceptLabel}，可用時段已重新檢查。`;
  return [decision('accept', acceptLabel, done), reject(rejectLabel)];
}

function candidateItem(candidate, correctionContext) {
  const item = document.createElement('li');
  item.className = 'cp-list-item cp-event';
  item.dataset.candidateId = candidate.candidateId;
  item.dataset.status = candidate.status;
  item.dataset.version = String(candidate.expectedVersion);
  item.dataset.candidateGroup = candidateGroup(candidate);
  item.dataset.candidateTitle = candidateSubject(candidate).title;
  item.innerHTML = assertRenderable(
    `<div class="cp-row"><div class="cp-main"><strong class="cp-headline"></strong><p class="cp-subtle cp-detail"></p><ul class="cp-validation" data-validation-errors></ul><p class="cp-subtle cp-meta"></p></div><dl class="cp-diff" data-candidate-diff></dl><div class="cp-actions"></div></div>`
  );
  const headline = candidateHeadline(candidate);
  const mark = document.createElement('mark');
  mark.textContent = headline.mark;
  if (headline.deleted) mark.className = 'cp-mark-del';
  item.querySelector('strong').append(headline.before, mark);
  const detail = item.querySelector('.cp-detail');
  detail.textContent = candidateDetail(candidate);
  if (detail.textContent === '') detail.remove();
  const changed =
    Array.isArray(candidate.changedFields) && candidate.changedFields.length > 0
      ? `變更 ${candidate.changedFields.map((field) => FIELD_LABELS[field] ?? '其他欄位').join('、')}`
      : '';
  const meta = item.querySelector('.cp-meta');
  meta.append(
    [changed, '偵測 '].filter(Boolean).join('・'),
    ...whenSpans(timeParts(candidate.createdAt))
  );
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
    meta.before(suggestion);
    const createBooking = document.createElement('button');
    createBooking.className = 'cp-button cp-button-primary';
    createBooking.textContent = `為${candidate.suggestedPatientName}建立預約`;
    createBooking.disabled =
      candidate.startsAt === null ||
      Number.isNaN(Date.parse(String(candidate.startsAt)));
    createBooking.addEventListener('click', () =>
      handOffCandidate(candidate, createBooking)
    );
    item.querySelector('.cp-actions').append(createBooking);
  }
  const validation = item.querySelector('[data-validation-errors]');
  for (const code of candidate.validationErrors) {
    const error = document.createElement('li');
    error.textContent = VALIDATION_LABELS[code] ?? '資料無法安全判讀';
    validation.append(error);
  }
  if (candidate.validationErrors.length === 0) validation.remove();
  const actions = item.querySelector('.cp-actions');
  if (
    candidate.kind === 'invalid_format' &&
    candidate.status !== 'unmatched' &&
    candidate.status !== 'conflict'
  ) {
    const correct = document.createElement('button');
    correct.className = 'cp-button cp-button-primary';
    correct.textContent = '修正格式';
    // 同卡的決定還在送出時不開修正對話框（處理中只標 aria-disabled，仍收得到 click）。
    correct.addEventListener('click', () => {
      if (!isLocked(correct))
        openCorrectionDrawer(candidate, correctionContext, correct);
    });
    actions.append(correct);
  }
  for (const decision of candidateDecisions(candidate)) {
    const button = document.createElement('button');
    button.className = `cp-button${decision.primary ? ' cp-button-primary' : ''}`;
    button.textContent = decision.label;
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
    root.querySelector('[data-candidates-heading]')?.focus();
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
  const index = visibleCandidateIndex(candidate.candidateId);
  const outcome = outcomeMessage(response);
  try {
    await renderApplication();
  } catch (error) {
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
  announce(outcome ?? message);
  focusCandidateAt(index);
}

async function candidateFailed(candidate, error, button) {
  if (error?.status !== 409) {
    showInlineError(button.closest('li'), error);
    button.focus();
    return;
  }
  // 409：別人已處理或資料已更新。自動重讀清單，再把說明留在同一張卡上。
  const index = visibleCandidateIndex(candidate.candidateId);
  // 伺服器給了明確原因（例如時段已過）就照實說，不走「請通知管理者」。
  const serverReason =
    typeof error.reason === 'string' ? error.message : undefined;
  let message =
    '這筆變更剛被其他人處理或已更新，清單已重新讀取；請確認後再操作。';
  try {
    await renderApplication();
  } catch {
    message =
      '這筆變更剛被其他人處理或已更新，但清單暫時無法重新讀取；請稍後再試。';
  }
  const card = candidateCard(candidate.candidateId);
  if (card === null) {
    announce(message);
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
      ? `${serverReason}這筆 Google 變更沒有寫入；不採用時，請按卡片上的另一個按鈕。`
      : unchanged
        ? '系統目前無法處理這筆變更（對應的預約可能已不存在或資料不一致），重試也不會成功。這筆變更不會寫入；請通知管理者處理。'
        : message
  );
  card.querySelector('.cp-actions button')?.focus();
}

window.addEventListener(
  'beauessence:calendar-booking-created',
  async (event) => {
    const candidateId = event.detail?.candidateId;
    if (
      typeof candidateId !== 'string' ||
      candidateId !== candidateAwaitingBooking ||
      root === undefined
    )
      return;
    candidateAwaitingBooking = undefined;
    document.documentElement.classList.add('calendar-pilot-active');
    document.body.append(root);
    try {
      await renderApplication();
      announce('預約已建立；請確認後將原本的事件標記為已處理。');
    } catch {
      announce(
        '預約已建立，但待確認清單暫時無法重新讀取；請稍後重新整理頁面並標記已處理。',
        'error'
      );
    }
  }
);

function openCorrectionDrawer(candidate, context, opener) {
  const dialog = root.querySelector('[data-correction-dialog]');
  dialog.innerHTML = assertRenderable(`
    <div data-client-form class="cp-correction" data-correction-form>
      <div class="cp-row"><div><p class="cp-kicker">格式需修正</p><h2>修正格式</h2></div><button class="cp-button" type="button" data-close-correction>關閉</button></div>
      <p class="cp-alert">只能從選單選擇合成代碼與時段；不能輸入姓名、電話、來源、麻醉或任何病歷文字。</p>
      <label>修正類型<select name="kind"><option value="appointment">預約</option><option value="busy">忙碌</option></select></label>
      <fieldset data-appointment-correction><legend>預約</legend><div class="cp-form"><label>合成患者<select name="patientCode"></select></label><label>掛號別<select name="bookingKind"><option value="initial">初診</option><option value="follow_up">回診</option></select></label><label>項目<select name="serviceId"><option value="service_snoring">止鼾</option><option value="service_aesthetic">醫美</option></select></label><label>日期<select data-slot-day></select></label><label><span>可預約的 30 分鐘時段<span class="cp-nowrap">（台北）</span></span><select name="startsAt"></select></label></div></fieldset>
      <fieldset data-busy-correction hidden><legend>忙碌</legend><div class="cp-form"><label>原因<select name="busyReason"><option value="meeting">會議</option><option value="leave">休假</option><option value="training">教育訓練</option><option value="other">其他</option></select></label><label>時間類型<select name="timeKind"><option value="timed">指定起訖</option><option value="all_day">整天／跨日</option></select></label><label data-timed-field><span>開始時間<span class="cp-nowrap">（台北）</span></span><input name="busyStartsAt" type="datetime-local" step="60" required /></label><label data-timed-field><span>結束時間<span class="cp-nowrap">（台北）</span></span><input name="busyEndsAt" type="datetime-local" step="60" required /></label><label data-all-day-field hidden>開始日期<input name="startDate" type="date" required disabled /></label><label data-all-day-field hidden><span>結束日期<span class="cp-nowrap">（不含）</span></span><input name="endDate" type="date" required disabled /></label></div></fieldset>
      <p class="cp-alert" data-tone="error" role="alert" id="cp-correction-error" data-correction-error hidden></p>
      <button class="cp-button cp-button-primary" type="submit">重新檢查並核准</button>
    </div>`);
  activateFormPlaceholders(dialog);
  // 寫出 Google 日曆上的原始時間，看得出要修的是哪一筆。放在固定的標題列下面：
  // 320 寬時它在標題列裡要占三行，標題列就超過對話框的四分之一。
  const original = document.createElement('p');
  original.className = 'cp-subtle';
  if (candidate.startsAt === null || candidate.endsAt === null)
    original.textContent = 'Google 日曆上的時間無法判讀';
  else
    original.append(
      'Google 日曆：',
      ...whenSpans(rangeParts(candidate.startsAt, candidate.endsAt))
    );
  dialog.querySelector('[data-correction-form] > .cp-row').after(original);
  const form = dialog.querySelector('[data-correction-form]');
  const patientSelect = form.querySelector('[name="patientCode"]');
  for (const patient of context.patients) {
    const option = document.createElement('option');
    option.value = patient.patientCode;
    option.textContent = patientLabel(patient.patientCode);
    patientSelect.append(option);
  }
  const booking = form.querySelector('[name="bookingKind"]');
  const refreshCorrectionSlots = () =>
    renderSlotOptions(
      form,
      context.availability,
      booking.value,
      context.expiresAt,
      candidate.startsAt
    );
  booking.addEventListener('change', refreshCorrectionSlots);
  refreshCorrectionSlots();
  const kind = form.querySelector('[name="kind"]');
  const appointmentFields = form.querySelector('[data-appointment-correction]');
  const busyFields = form.querySelector('[data-busy-correction]');
  const toggleKind = () => {
    const appointment = kind.value === 'appointment';
    appointmentFields.hidden = !appointment;
    busyFields.hidden = appointment;
    for (const control of appointmentFields.querySelectorAll('input, select'))
      control.disabled = !appointment;
    for (const control of busyFields.querySelectorAll('input, select'))
      control.disabled = appointment;
    if (!appointment) toggleTimeKind();
  };
  kind.addEventListener('change', toggleKind);
  const timeKind = form.querySelector('[name="timeKind"]');
  const toggleTimeKind = () => {
    if (kind.value !== 'busy') return;
    const allDay = timeKind.value === 'all_day';
    for (const label of form.querySelectorAll('[data-timed-field]')) {
      label.hidden = allDay;
      label.querySelector('input').disabled = allDay;
    }
    for (const label of form.querySelectorAll('[data-all-day-field]')) {
      label.hidden = !allDay;
      label.querySelector('input').disabled = !allDay;
    }
  };
  timeKind.addEventListener('change', toggleTimeKind);
  if (candidate.startsAt !== null) {
    form.querySelector('[name="busyStartsAt"]').value = taipeiLocalValue(
      candidate.startsAt
    );
    form.querySelector('[name="busyEndsAt"]').value = taipeiLocalValue(
      candidate.endsAt
    );
  }
  toggleKind();
  toggleTimeKind();
  dialog
    .querySelector('[data-close-correction]')
    .addEventListener('click', () => dialog.close());
  const errorNode = form.querySelector('[data-correction-error]');
  // 錯誤寫在對話框裡、指向要改的欄位；對話框外的內容在 modal 開啟時看不到。
  const invalid = (message, name) =>
    Object.assign(new Error(message), {
      field: form.querySelector(`[name="${name}"]`)
    });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = form.querySelector('[type="submit"]');
    const release = lockButton(submit, '正在檢查…');
    if (release === undefined) return;
    for (const field of form.querySelectorAll('[aria-invalid]')) {
      field.removeAttribute('aria-invalid');
      field.removeAttribute('aria-describedby');
    }
    errorNode.hidden = true;
    try {
      const fields = Object.fromEntries(new FormData(form));
      let correction;
      if (fields.kind === 'appointment') {
        if (!fields.startsAt)
          throw invalid('目前沒有可預約的 30 分鐘時段。', 'startsAt');
        correction = {
          kind: 'appointment',
          patientCode: fields.patientCode,
          bookingKind: fields.bookingKind,
          serviceId: fields.serviceId,
          startsAt: fields.startsAt
        };
      } else if (fields.timeKind === 'all_day') {
        if (!fields.startDate) throw invalid('請選擇開始日期。', 'startDate');
        if (!fields.endDate || fields.endDate <= fields.startDate)
          throw invalid('整天忙碌的結束日期必須晚於開始日期。', 'endDate');
        correction = {
          kind: 'busy',
          busyReason: fields.busyReason,
          timeRange: {
            kind: 'all_day',
            startDate: fields.startDate,
            endDate: fields.endDate
          }
        };
      } else {
        let busyStartsAt;
        let busyEndsAt;
        try {
          busyStartsAt = toUtc(fields.busyStartsAt);
        } catch (error) {
          throw invalid(error.message, 'busyStartsAt');
        }
        try {
          busyEndsAt = toUtc(fields.busyEndsAt);
        } catch (error) {
          throw invalid(error.message, 'busyEndsAt');
        }
        if (Date.parse(busyEndsAt) <= Date.parse(busyStartsAt))
          throw invalid('忙碌結束時間必須晚於開始時間。', 'busyEndsAt');
        correction = {
          kind: 'busy',
          busyReason: fields.busyReason,
          timeRange: {
            kind: 'timed',
            startsAt: busyStartsAt,
            endsAt: busyEndsAt
          }
        };
      }
      await request(`/calendar/candidates/${candidate.candidateId}/correct`, {
        method: 'POST',
        body: JSON.stringify({
          idempotencyKey: idempotency('candidate_correct'),
          expectedVersion: candidate.expectedVersion,
          ...correction
        })
      });
    } catch (error) {
      release();
      errorNode.textContent = error?.message ?? GENERIC_ERROR_MESSAGE;
      errorNode.hidden = false;
      if (error?.field) {
        error.field.setAttribute('aria-invalid', 'true');
        error.field.setAttribute('aria-describedby', errorNode.id);
        error.field.focus();
      } else submit.focus();
      return;
    }
    dialog.close();
    await candidateDecided(
      candidate,
      kind.value === 'busy'
        ? '格式已修正，客人不能再預約這段時間，稍後會同步到 Google 日曆。'
        : '格式已修正，稍後會同步到 Google 日曆。'
    );
  });
  dialog.addEventListener('close', () => opener?.focus(), { once: true });
  dialog.showModal();
  kind.focus();
}

const reviewCandidate = createCandidateReview({
  request,
  idempotency,
  confirmAction,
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
const handOffCandidate = createBookingHandoff({
  handoffToStaffWorkbench,
  announce,
  setAwaitingCandidate: (candidateId) => {
    candidateAwaitingBooking = candidateId;
  },
  target: window
});

function appointmentsHeading() {
  return root.querySelector('[data-appointments]')?.previousElementSibling;
}

function appointmentItem(appointment, context) {
  const item = document.createElement('li');
  item.className = 'cp-list-item cp-event';
  item.innerHTML = assertRenderable(
    `<div class="cp-row"><div><strong></strong><p class="cp-subtle"></p></div><div class="cp-actions"></div></div>`
  );
  item.querySelector('strong').textContent =
    `${patientLabel(appointment.patientCode)}・${appointment.bookingKind === 'initial' ? '初診' : '回診'}・${appointment.serviceId === 'service_snoring' ? '止鼾' : '醫美'}`;
  item
    .querySelector('p')
    .append(
      ...whenSpans(timeParts(appointment.startsAt)),
      `・${appointment.status === 'confirmed' ? '已成立' : '已取消'}`
    );
  if (appointment.status === 'confirmed') {
    const reschedule = document.createElement('button');
    reschedule.className = 'cp-button';
    reschedule.textContent = '改期';
    reschedule.addEventListener('click', () => {
      const actions = item.querySelector('.cp-actions');
      if (actions.querySelector('[data-reschedule-picker]') !== null) return;
      // 和修正對話框同一套：先選日期、再選當天可預約的時段，看得到的標籤。
      const picker = document.createElement('div');
      picker.className = 'cp-inline-field';
      picker.dataset.reschedulePicker = '';
      const dayLabel = document.createElement('label');
      dayLabel.textContent = '新的日期';
      const day = document.createElement('select');
      day.dataset.slotDay = '';
      dayLabel.append(day);
      const timeLabel = document.createElement('label');
      const zone = document.createElement('span');
      zone.className = 'cp-nowrap';
      zone.textContent = '（台北）';
      const timeName = document.createElement('span');
      timeName.append('新的時段', zone);
      timeLabel.append(timeName);
      const time = document.createElement('select');
      time.name = 'startsAt';
      timeLabel.append(time);
      picker.append(dayLabel, timeLabel);
      renderSlotOptions(
        picker,
        context.availability,
        appointment.bookingKind,
        context.expiresAt,
        appointment.startsAt
      );
      const confirm = document.createElement('button');
      confirm.className = 'cp-button cp-button-primary';
      confirm.textContent = '確認改期';
      confirm.addEventListener('click', async () => {
        const release = lockButton(confirm, '正在改期…');
        if (release === undefined) return;
        try {
          if (!time.value) throw new Error('目前沒有可預約的時段。');
          await request(
            `/calendar/synthetic-appointments/${appointment.appointmentId}/reschedule`,
            {
              method: 'POST',
              body: JSON.stringify({
                idempotencyKey: idempotency('reschedule'),
                expectedVersion: appointment.version,
                startsAt: time.value
              })
            }
          );
          await renderApplication();
          announce(
            '合成預約已改期，稍後會同步到 Google 日曆。',
            'info',
            appointmentsHeading()
          );
        } catch (error) {
          release();
          showInlineError(item, error);
          confirm.focus();
        }
      });
      actions.append(picker, confirm);
      day.focus();
    });
    const cancel = document.createElement('button');
    cancel.className = 'cp-button cp-button-danger';
    cancel.textContent = '取消預約';
    const label = item.querySelector('strong').textContent;
    cancel.addEventListener('click', () =>
      cancelAppointment(appointment, cancel, {
        pending: '正在取消…',
        done: '合成預約已取消，稍後會從 Google 日曆移除。',
        confirm: {
          title: '取消這筆合成預約？',
          detail: `「${label}」${displayTime(appointment.startsAt)} 的預約會被取消，時段會釋出。${UNDOABLE}`,
          confirmLabel: '確認取消預約'
        }
      })
    );
    item.querySelector('.cp-actions').append(reschedule, cancel);
  }
  return item;
}

function availabilityItem(block) {
  const item = document.createElement('li');
  item.className = 'cp-list-item cp-event';
  item.dataset.kind = block.kind;
  const strong = document.createElement('strong');
  strong.textContent = readableLabel(block.displayLabel);
  const time = document.createElement('p');
  time.className = 'cp-subtle';
  const kind =
    block.kind === 'busy'
      ? '忙碌・全線'
      : block.bookingKind === 'follow_up'
        ? '預約・回診線'
        : '預約・初診線';
  time.append(
    `${kind}・`,
    ...whenSpans(rangeParts(block.startsAt, block.endsAt))
  );
  item.append(strong, time);
  return item;
}

function toUtc(localValue) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(localValue))
    throw new Error('請選擇完整日期與時間。');
  return new Date(`${localValue}:00+08:00`).toISOString();
}

/**
 * 建一份新的畫面（尚未放進頁面）。資料讀完、內容填好後才一次換掉舊畫面，
 * 所以重繪時頁面不會先塌成空骨架，捲動位置也不必靠瀏覽器的捲動錨定。
 * review：同步摘要與待審清單；maintainer：日曆來源與合成預約工具
 * （MAINTAINER-ROLE-2026-12-15）；denied：非維護者開了維護者頁。
 */
function applicationShell({ isPatient, view, denied, showMaintainerLink }) {
  const template = document.createElement('div');
  const maintainerPage = view === 'maintainer';
  const pageLink = maintainerPage
    ? `<a class="cp-button${denied ? ' cp-button-primary' : ''}" href="${REVIEW_HREF}" data-back-to-review>回到日曆審核</a>`
    : showMaintainerLink
      ? `<a class="cp-button" href="${MAINTAINER_HREF}" data-maintainer-link>維護者工具</a>`
      : '';
  const reviewPage = view === 'review' && !isPatient && !denied;
  const syncDetails =
    '<details class="cp-sync" data-sync-details><summary data-sync-summary></summary><div class="cp-status" data-status-grid></div></details>';
  const chips = Object.keys(FILTERS)
    .map(
      (value) =>
        `<button class="cp-chip" type="button" data-filter="${value}" aria-pressed="${value === 'all'}"></button>`
    )
    .join('');
  const reviewBody = `<section class="cp-review"><h2 class="cp-sr-heading" id="cp-candidates-heading" tabindex="-1" data-candidates-heading>待確認的 Google 日曆變更</h2><div class="cp-chips" role="group" aria-label="看哪一類" data-candidate-filter data-value="all">${chips}</div><p class="cp-status-line" role="status" data-status-line></p><ul class="cp-list" data-candidates></ul></section>`;
  const maintainerBody = `<section class="cp-card cp-two"><h2>日曆來源</h2><p>切換前會驗證讀寫與格式；失敗時維持舊來源。</p><ul class="cp-list" data-sources></ul></section>
        <section class="cp-card cp-two"><h2>建立合成預約</h2><div data-client-form class="cp-form" data-appointment-form><label>合成患者<select name="patientCode" required></select></label><label>掛號別<select name="bookingKind"><option value="initial">初診</option><option value="follow_up">回診</option></select></label><label>項目<select name="serviceId"><option value="service_snoring">止鼾</option><option value="service_aesthetic">醫美</option></select></label><label>日期<select data-slot-day></select></label><label><span>可用時段<span class="cp-nowrap">（台北）</span></span><select name="startsAt" required></select></label><button class="cp-button cp-button-primary cp-full" type="submit">建立並同步到 Google 日曆</button></div></section>
        <section class="cp-card cp-two"><h2>合成預約</h2><ul class="cp-list" data-appointments></ul></section>
        <section class="cp-card cp-two"><h2>已核准的時段</h2><p>文字標籤同時區分預約與忙碌，不只依靠顏色。</p><ul class="cp-list" data-availability></ul></section>`;
  // 待審清單排在最前面：手機上先看到要決定的那一筆（A1）。
  template.innerHTML = assertRenderable(`
    <div class="cp-shell">
      <a class="skip-link" href="#cp-main">跳至主要內容</a>
      <header class="cp-topbar">
        <div class="cp-brand"><img src="/assets/brand-mark.webp" alt="" /><div><strong>一森渼診所</strong><span>日曆同步測試</span></div></div>
        <div class="cp-actions"><span class="cp-badge">測試資料</span>${pageLink}${isPatient ? '' : '<a class="cp-button" href="/staff" data-back-to-workbench>返回工作臺</a>'}<button class="cp-button" data-logout>登出</button></div>
      </header>
      <main class="cp-grid" id="cp-main">
        ${
          reviewPage
            ? `<section class="cp-head"><div class="cp-row"><h1>${pageHeading(isPatient, view)}</h1><div class="cp-reread"><span class="cp-read" data-read-at></span><button class="cp-button" type="button" data-refresh>重新讀取</button></div></div><p class="cp-lead" data-lead></p><div class="cp-syncbox" data-sync-box>${syncDetails}</div></section>`
            : `<section class="cp-card cp-overview"><div class="cp-row"><div><h1>${pageHeading(isPatient, view)}</h1>${isPatient ? '<p>Google 與網頁共用同一份可用時段；外部變更必須審核後才會占用。</p>' : ''}</div><p class="cp-alert">不得輸入真實資料</p></div>${denied ? `<p class="cp-alert" data-tone="error" role="alert" data-maintainer-denied>${MAINTAINER_DENIED}</p>` : syncDetails}${isPatient || maintainerPage ? '<p class="cp-status-line" role="status" data-status-line></p>' : ''}</section>`
        }
        ${denied || isPatient ? '' : maintainerPage ? maintainerBody : reviewBody}
      </main>
      ${denied || isPatient || maintainerPage ? '' : '<dialog class="cp-dialog" data-correction-dialog aria-label="修正格式"></dialog>'}
    </div>`);
  const shell = template.firstElementChild;
  activateFormPlaceholders(shell);
  return shell;
}

function pageHeading(isPatient, view) {
  if (isPatient) return '合成患者預約測試';
  return view === 'maintainer' ? '維護者工具' : '日曆和診所不一樣的';
}

function empty(list, text) {
  const item = document.createElement('li');
  item.className = 'cp-empty';
  item.textContent = text;
  list.append(item);
}

/**
 * 讀完資料才換掉畫面；讀取失敗時丟出錯誤，舊畫面原樣保留。狀態列
 * （[data-status-line]）是同一個節點，換畫面時搬進新畫面，報讀器不會失去它。
 */
async function renderApplication() {
  const isPatient =
    location.pathname === '/booking' ||
    location.pathname.endsWith('/patient.html');
  const plan = planCalendarScreen({
    search: location.search,
    role: calendarPilotVerifiedActor()?.actorRole,
    isPatient
  });
  if (root.querySelector(':scope > .cp-shell') === null)
    bootStatusView('正在讀取日曆資料…');
  let denied = plan.denied;
  let data = new Map();
  if (!denied) {
    try {
      data = new Map(
        await Promise.all(
          plan.requests.map(async (path) => [path, await request(path)])
        )
      );
    } catch (error) {
      // 維護者頁的讀取被伺服器拒絕：和非維護者一樣只顯示說明，不當成登入失效。
      if (plan.view !== 'maintainer' || error?.status !== 403) throw error;
      denied = true;
    }
  }
  currentView = plan.view;
  const sync = data.get('/calendar/status');
  const sources = data.get('/calendar/sources') ?? [];
  const candidates = data.get('/calendar/candidates') ?? [];
  const availability = data.get('/calendar/availability');
  const appointments = data.get('/calendar/synthetic-appointments') ?? [];
  const patients = data.get('/calendar/synthetic-patients') ?? [];
  const shell = applicationShell({
    isPatient,
    view: plan.view,
    denied,
    showMaintainerLink: plan.showMaintainerLink
  });
  shell.querySelector('[data-logout]').addEventListener('click', async () => {
    if (logoutBusy) return;
    logoutBusy = true;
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
  document.title = `${pageHeading(isPatient, plan.view)}｜一森渼診所`;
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
  const reviewPage = plan.view === 'review' && !isPatient && !denied;
  if (sync !== undefined) {
    // 手機上同步指標收成一行摘要（點開看時間），桌機預設展開。
    const stale = staleSyncNotice(sync);
    // 停了就不能再寫「同步正常」：伺服器的 health 只有下一次同步才會改。
    const health =
      stale !== '' && sync.lastSuccessfulSyncAt
        ? '已停止'
        : (HEALTH_LABELS[sync.health] ?? '未知');
    shell.querySelector('[data-sync-summary]').textContent = reviewPage
      ? '同步資訊'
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
      (reviewPage && ['degraded', 'expired'].includes(sync.health)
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
    else lead.textContent = sync === undefined ? '' : emptyListText(sync);
    const candidateList = shell.querySelector('[data-candidates]');
    for (const candidate of candidates)
      candidateList.append(
        candidateItem(candidate, {
          patients,
          availability,
          expiresAt: sync.expiresAt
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
        : `${FILTERS[filterBox.dataset.value]}：${visible} 筆`;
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
    const sourceList = shell.querySelector('[data-sources]');
    const labels = sourceLabels(sources);
    sources.forEach((source, index) =>
      sourceList.append(sourceItem(source, labels[index]))
    );
    if (sources.length === 0)
      empty(sourceList, '還沒有設定日曆來源，請通知管理者。');
    const appointmentList = shell.querySelector('[data-appointments]');
    for (const appointment of appointments)
      appointmentList.append(
        appointmentItem(appointment, {
          availability,
          expiresAt: sync.expiresAt
        })
      );
    if (appointments.length === 0) empty(appointmentList, '尚未建立合成預約。');
    const availabilityList = shell.querySelector('[data-availability]');
    for (const block of availability.blocks)
      availabilityList.append(availabilityItem(block));
    if (availability.blocks.length === 0)
      empty(availabilityList, '目前沒有已核准的占用時段。');
    const patientSelect = shell.querySelector('[name="patientCode"]');
    for (const patient of patients) {
      const option = document.createElement('option');
      option.value = patient.patientCode;
      option.textContent = patientLabel(patient.patientCode);
      patientSelect.append(option);
    }
    const appointmentForm = shell.querySelector('[data-appointment-form]');
    const bookingKindSelect = appointmentForm.querySelector(
      '[name="bookingKind"]'
    );
    const refreshSlots = () =>
      renderSlotOptions(
        appointmentForm,
        availability,
        bookingKindSelect.value,
        sync.expiresAt
      );
    bookingKindSelect.addEventListener('change', refreshSlots);
    refreshSlots();
    appointmentForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const button = event.currentTarget.querySelector('button');
      button.disabled = true;
      try {
        const form = Object.fromEntries(new FormData(event.currentTarget));
        await request('/calendar/synthetic-appointments', {
          method: 'POST',
          body: JSON.stringify({
            idempotencyKey: idempotency('appointment'),
            expectedVersion: 0,
            patientCode: form.patientCode,
            bookingKind: form.bookingKind,
            serviceId: form.serviceId,
            startsAt: form.startsAt
          })
        });
        await renderApplication();
        announce(
          '合成預約已建立，稍後會同步到 Google 日曆。',
          'info',
          root.querySelector('[data-appointment-form]')
        );
      } catch (error) {
        showInlineError(appointmentForm, error);
      } finally {
        button.disabled = false;
      }
    });
  }

  const previous = root.querySelector(':scope > .cp-shell');
  if (plan.view !== 'review' || isPatient) filterSummary = '';
  statusMessage = null;
  const details = shell.querySelector('[data-sync-details]');
  if (details !== null)
    details.open =
      previous?.querySelector('[data-sync-details]')?.open ??
      (!reviewPage && !window.matchMedia('(max-width: 48rem)').matches);
  if (previous === null) {
    root.replaceChildren(shell);
    paintStatus();
    return;
  }
  // 保留員工選好的候選類型，清單才不會在決定後突然變長、跳到別處。
  const filterValue = previous.querySelector('[data-candidate-filter]')?.dataset
    .value;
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
}

/** 重新整理：重讀同步狀態與清單；401／403 回登入，其他失敗留在按鈕旁。 */
async function refreshAll(button) {
  const release = lockButton(button, '正在讀取…');
  if (release === undefined) return;
  try {
    await renderApplication();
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
  announce('已讀取最新的同步狀態與待審清單。');
  root.querySelector('[data-refresh]')?.focus();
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
    throw new Error('請重新完成工作階段驗證。');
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
});
