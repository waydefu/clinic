// Trusted Types 的 default policy。必須第一個匯入：它要在任何模組
// 有機會寫 innerHTML 之前就註冊好。
import { assertRenderable } from './modules/trusted-html.js';
import {
  BOOKING_KIND_LABELS,
  CLINIC,
  PATIENT_REQUEST_TAGS,
  PATIENT_SERVICES,
  WEEKDAY_LABELS
} from './modules/constants.js';
import { renderTagOptions } from './modules/tag-picker.js';
import { openPolicyDialog } from './modules/policy-dialog.js';
import {
  fieldErrors,
  phoneBeforeNationality,
  phoneHint
} from './modules/patient-registry.js';
import { isUpcomingSlot } from './modules/schedule-engine.js';
import {
  DEFAULT_ANNOUNCEMENT_BODY,
  storageKey
} from './modules/state-schema.js';
import {
  emptyState,
  escapeHtml,
  formatFullDate,
  formatTime,
  groupSlotsByDate,
  spriteIcon
} from './modules/ui-format.js';
import { apiClient } from './modules/api-client.js';
import { isSlotLost } from './modules/api-client.js';
import {
  isInternalTestBookingEnabled,
  PATIENT_LOOKUP_ERROR,
  resolveApiClient,
  submitFailureText,
  userErrorMessage
} from './modules/api-client.js';
import { runPendingAction } from './modules/async-action.js';
import { scrollBehavior, scrollToElement } from './modules/scroll-motion.js';

const identityKeyStorage = 'beauessence_patient_last_identity';
const isOnline = !['127.0.0.1', 'localhost'].includes(window.location.hostname);
// 資料去向的告知（AUD-15）。patient.html 內的預設文字是「本機模式」：資料只在
// 這台瀏覽器（沒有 JavaScript 時也正確）。API 模式（內部測試路由）會把資料送到
// 診所的測試伺服器，同樣那幾句就必須換掉，不能照樣說「只存瀏覽器」。
const apiMode = isInternalTestBookingEnabled();
const API_STORAGE_NOTICE = {
  // 長度與 patient.html 的預設句相近：換字時橫幅行數不變，頁面不位移（CLS）。
  warning:
    '合成測試預覽｜勿填真實患者或健康資料；請只用虛構的姓名、電話與出生月日。',
  confirmation: '我了解此頁為測試版本，填寫的資料會送到診所的測試伺服器。',
  confirmationError: '請勾選此項才能送出：確認資料會送到診所的測試伺服器。',
  announcement: '目前為測試版本，輸入的資料會送到診所的測試伺服器。'
};
// 本機／線上預覽模式（資料只在這台瀏覽器）才明確設定的兩句；靜態預設是中性文字。
const LOCAL_STORAGE_NOTICE = {
  warning: '合成測試預覽｜勿填真實患者或健康資料；測試資料只存本機瀏覽器。',
  confirmation: '我了解此頁為測試版本，填寫的資料只會保存在我這台裝置的瀏覽器。'
};
const elements = Object.fromEntries(
  [...document.querySelectorAll('[id]')].map((element) => [element.id, element])
);
// 後備文案只給「JS 沒跑」。JS 在跑時失敗不再打開它（它會叫人檢查 JavaScript）；
// 線上模式載入中直接顯示（停用的）流程與載入說明，不留空白。
elements['booking-fallback'].hidden = true;
const panels = [...document.querySelectorAll('[data-booking-step]')];
const progress = document.querySelector('[data-step-progress]');
const indicators = [...document.querySelectorAll('[data-step-indicator]')];
const bookingResultPanel = document.querySelector('[data-booking-result]');
// 黏在頂端的頁首：程式捲動交給 scroll-motion 讓開它（WebKit 不一定理 scroll-padding）。
const header = document.querySelector('.patient-header');
// 鍵盤觸發（detail 0）不做捲動動畫（booking-19）；undefined 交回減少動態偏好。
const instantIfKeyboard = (event) =>
  event.detail === 0 ? 'instant' : undefined;

// 線上模式在連線模組載入前沒有 client：不能先用只存瀏覽器的本機版頂著，否則預約會
// 顯示成功，診所卻收不到。
let client = apiMode ? undefined : apiClient;
let state;
let selectedBookingType = 'initial';
let selectedServiceId;
let selectedSlotId;
let completedAppointmentId;
let completedAppointment;
let activeSlotDate;
let activeSlotMonth;
let managedAppointments = [];
let lastLookupVerification;
// 查到回診指示、還沒按「預約回診時段」：查詢結果與查詢時輸入的電話生日。
let returnInvite;
let bookingManagementReturnFocus;
let verifiedReturnBooking = false;
// 身分欄位的值是回診確認帶入的（不是使用者自己打的）；只有這時才能替他清掉。
let carriedReturnContact = false;
let bookingSubmissionPending = false;
// 送出過、但不知道有沒有建立的內容，與最後一次送的時間：只要還有一筆，之後離線、
// 漏填、改了內容或被拒絕，都不能只說「未送出」。
const unsureSends = new Map();
const EARLIER_SEND = `前一次送出的結果還不確定，可能已經建立，請來電 ${CLINIC.phoneDisplay} 確認。`;
const notSent = (label, text) =>
  unsureSends.size === 0
    ? `${label}：${text}`
    : `${EARLIER_SEND}這次沒有送出：${text}`;
// 同一份內容得到明確的答覆，那一筆就有結果了。五分鐘內、同一次回診確認底下重送才是
// 同一個請求（internal-test-booking-transport 的 stickyKey）；超過、重新確認過身分或
// 內容不同，前一筆仍然不明。
const sameSend = (key, startedAt) => startedAt - unsureSends.get(key) < 290_000;
let managedConfirmationPending = false;
let patientContextGeneration = 0;
const pendingManagedOperations = new Set();
let gridRefreshGeneration = 0;
// 先繪製固定選項預留版面；資料到達才啟用。
let dataReady = false;
let serviceWait; // 時段讀取中先選了看診項目：10 秒提示的計時器 id；有值＝讀完要接著走
let stateReadPending = apiMode;
let stateReadGeneration = 0;
let maintenanceWasActive = false;
let maintenanceResumeTimer;

function myPatientId() {
  try {
    return window.localStorage.getItem(identityKeyStorage) ?? undefined;
  } catch {
    return undefined;
  }
}
function rememberPatient(patientId) {
  try {
    window.localStorage.setItem(identityKeyStorage, patientId);
  } catch {
    /* 無痕模式等情境下略過記憶 */
  }
}

function isContractBooking(result) {
  return (
    result !== null &&
    typeof result === 'object' &&
    typeof result.appointmentId === 'string' &&
    result.state === undefined &&
    !Array.isArray(result.appointments)
  );
}

function managedFromContract(result, extras = {}) {
  return {
    id: result.appointmentId,
    startsAt: result.startsAt,
    status: result.status ?? 'confirmed',
    // 查詢（GET /bookings/:id）的回應自帶 bookingKind 與 slotId；沒有它們，
    // 改期選項（同掛號別、排除原時段）就算不出來。呼叫端另給的值優先。
    bookingKind: extras.bookingKind ?? result.bookingKind,
    itemLabel: extras.itemLabel ?? '',
    slotId: extras.slotId ?? result.slotId,
    maskedName: result.maskedName
  };
}

function rememberManagedAppointment(appointment) {
  managedAppointments = [
    appointment,
    ...managedAppointments.filter((item) => item.id !== appointment.id)
  ];
  lastLookupVerification = lastLookupVerification ?? {};
  renderManagedAppointments();
}

async function refreshPublishedGrid(context) {
  if (!apiMode || !currentPatientContext(context)) return;
  const readGeneration = stateReadGeneration;
  const generation = ++gridRefreshGeneration;
  const { refreshPublishedOccupancy } =
    await import('./modules/internal-test-booking-transport.js');
  if (!currentPatientContext(context)) return;
  const { slots, slotsUnread } = await refreshPublishedOccupancy(
    (path) => client.request(path),
    state
  );
  // Refresh public occupancy only, never the captured patient state.
  if (
    currentPatientContext(context) &&
    readGeneration === stateReadGeneration &&
    generation === gridRefreshGeneration
  )
    state = { ...state, slots, slotsUnread };
}

// 主流程 status 唯一播報；modal 內改由 lookup status 播報。
let inlineStatus;
// 成功與進度只給報讀器；只有第一步的錯誤才佔版面。
function syncStatusVisibility() {
  const status = elements['patient-status'];
  const hidden =
    status.dataset.state !== 'error' ||
    document.body.dataset.bookingFlowStep !== '1';
  status.classList.toggle('visually-hidden', hidden);
  // 手機版 .status-message 的 position: static 會蓋掉 .visually-hidden 的 absolute，
  // 隱藏區就佔回 54px；用 CSSOM（CSP 允許）直接指定。
  status.style.position = hidden ? 'absolute' : '';
}
// 訊息裡的診所電話一律做成可撥的連結（年長者在手機上直接點）。
function setText(element, text) {
  const [head, ...rest] = text.split(CLINIC.phoneDisplay);
  if (rest.length === 0) return void (element.textContent = text);
  const link = document.createElement('a');
  link.href = CLINIC.phoneHref;
  link.textContent = CLINIC.phoneDisplay;
  element.replaceChildren(head, link, rest.join(CLINIC.phoneDisplay));
}

function message(text, tone = 'info', anchorId, retry) {
  const dialog = elements['booking-management-dialog'];
  const inLookup = dialog.open && anchorId === 'booking-lookup-status';
  if (!inLookup) {
    setText(elements['patient-status'], text);
    elements['patient-status'].dataset.state = tone;
    syncStatusVisibility();
  }
  const target = anchorId === undefined ? undefined : elements[anchorId];
  if (inlineStatus !== undefined && inlineStatus !== target) {
    inlineStatus.hidden = true;
    inlineStatus.textContent = '';
  }
  inlineStatus = target;
  if (target !== undefined) {
    setText(target, text);
    target.dataset.state = tone;
    target.hidden = false;
  }
  if (retry !== undefined)
    addRetry(target ?? elements['patient-status'], retry);
}

// 問題處理好了，就把說明收掉；看不到的主狀態留著同一句，回到第一步會再出現。
function clearMessage(id) {
  elements[id].toggleAttribute('hidden', true);
  elements[id].textContent = '';
  elements['patient-status'].textContent = '';
}

function addRetry(box, retry) {
  const button = document.createElement('button');
  button.className = 'button button-tertiary inline-retry';
  button.type = 'button';
  button.textContent = '重試';
  button.addEventListener('click', () => retry());
  box.append(' ', button);
}

// 結果出現後把焦點與畫面帶到訊息：重畫卡片會讓按鈕消失，焦點不能掉到 body。
function reveal(anchorId, control) {
  scrollToElement(elements[anchorId], 'center', header);
  // 焦點不放在 live region（同一則訊息會被唸兩次）：查詢對話框移到結果卡，
  // 其餘回到剛按的控制項。finally 會重畫卡片，所以等它做完再移。
  queueMicrotask(() => {
    const card =
      anchorId === 'booking-lookup-status'
        ? elements['booking-lookup-results'].querySelector(
            '.booking-lookup-card'
          )
        : null;
    if (card !== null) card.tabIndex = -1;
    (card ?? control)?.focus({ preventScroll: true });
  });
}

async function runUiAction({
  control,
  pendingLabel,
  pendingMessage,
  anchorId,
  action,
  onSuccess,
  failureMessage = userErrorMessage,
  lockBooking = false,
  context,
  managedId
}) {
  if (
    !currentPatientContext(context) ||
    (lockBooking && bookingSubmissionPending)
  )
    return false;
  const unlockManaged = managedId && lockManagedOperation(context, managedId);
  if (managedId && !unlockManaged) return false;
  const unlock = lockBooking ? lockBookingControls() : undefined;
  try {
    if (pendingMessage !== undefined) message(pendingMessage, 'info', anchorId);
    const outcome = await runPendingAction({ control, pendingLabel, action });
    // A stale completion is not an unsuccessful write or a new retry.
    if (!samePatientGeneration(context)) return outcome.ok;
    if (
      !outcome.ok &&
      outcome.error.returnSessionExpired === true &&
      !currentReturnSession()
    ) {
      recoverExpiredReturnSession(anchorId);
      return false;
    }
    // Current 401 clears the token before this comparison.
    if (!currentPatientContext(context)) return outcome.ok;
    if (outcome.ok) {
      await onSuccess(outcome.value);
      if (
        anchorId === 'booking-lookup-status' &&
        elements['booking-management-dialog'].open
      )
        reveal(anchorId, control);
      return true;
    }
    const retry =
      outcome.retry === undefined
        ? undefined
        : () =>
            runUiAction({
              control,
              pendingLabel,
              pendingMessage,
              anchorId,
              action,
              onSuccess,
              failureMessage,
              lockBooking,
              context,
              managedId
            });
    const failure = failureMessage(outcome.error);
    const onSubmit = anchorId === 'patient-submit-status';
    // shortcut: 無 reason 時（本機 staging transport）退回以訊息「另選時段／改選對應」認出時段被搶。
    const slotLost = onSubmit && isSlotLost(outcome.error, failure);
    // 名額被搶：重讀公開時段並清掉選取，否則已被占的時段仍可再選。其他衝突保留選取。
    if (outcome.error.code === 'CONFLICT') {
      if (slotLost) selectedSlotId = undefined;
      await refreshPublishedGrid(context).catch(() => {});
      if (!currentPatientContext(context)) return false;
      renderSlots();
      renderManagedAppointments();
      if (document.body.dataset.bookingFlowStep === '3') renderConfirmation();
    }
    // 不是時段被搶的送出衝突：病患不一定能自己排除，給來電的路。
    let text = failure;
    if (onSubmit)
      text = submitFailureText(
        outcome.error,
        slotLost,
        failure,
        CLINIC.phoneDisplay
      );
    if (text !== failure && unsureSends.size > 0)
      text = `${EARLIER_SEND}這次無法在網路上完成預約。`;
    // 送出時時段被搶：回到步驟二（時段表已刷新），訊息放在那裡。
    if (slotLost) showStep(2);
    const anchor = slotLost ? 'patient-read-status' : anchorId;
    message(text, 'error', anchor, retry);
    if (anchor !== undefined) reveal(anchor, control);
    return false;
  } finally {
    unlock?.();
    unlockManaged?.();
  }
}

function lockBookingControls() {
  bookingSubmissionPending = true;
  const navigation = [
    ...document.querySelectorAll(
      '[data-booking-back], #booking-restart, #book-another, #booking-management-open, #booking-result-manage, #open-privacy-policy'
    )
  ];
  const inputs = [
    ...elements['patient-booking-form'].querySelectorAll(
      'input, select, textarea'
    )
  ];
  const disabled = inputs.map((input) => input.disabled);
  navigation.forEach((control) =>
    control.setAttribute('aria-disabled', 'true')
  );
  inputs.forEach((input) => {
    input.disabled = true;
  });
  return () => {
    bookingSubmissionPending = false;
    navigation.forEach((control) => control.removeAttribute('aria-disabled'));
    inputs.forEach((input, index) => {
      input.disabled = disabled[index];
    });
  };
}

function recoverExpiredReturnSession(anchorId) {
  const inLookup = elements['booking-management-dialog'].open;
  if (inLookup || !bookingResultPanel.hidden) {
    verifiedReturnBooking = false;
    selectedBookingType = 'initial';
    selectedSlotId = undefined;
    clearReturnContact();
    resetManagedContext();
    if (bookingResultPanel.hidden)
      showStep(1, { focusHeading: false, scroll: false });
    if (state !== undefined) renderAll();
    message(
      '回診身分確認已過期，請重新確認身分。',
      'error',
      inLookup ? 'booking-lookup-status' : anchorId
    );
    if (inLookup) elements['booking-lookup-phone'].focus();
  } else {
    restartBooking();
    message('回診身分確認已過期，請重新確認身分。', 'error');
  }
}

// 手機返回鍵跟著步驟走（modules/patient-history.js，用到才載入）。
let followHistory = () => {};

function showStep(step, { focusHeading = true, scroll = true, behavior } = {}) {
  // 回診 session 有效時第 3 步不要身分欄位（送出時本來就略過）。
  elements['patient-identity-section'].hidden = hasReturnSession();
  bookingResultPanel.hidden = true;
  document.body.dataset.bookingFlowStep = String(step);
  followHistory();
  elements['patient-hero'].hidden = step !== 1;
  elements['patient-step-title'].toggleAttribute('hidden', step === 1);
  elements['patient-preview-warning'].hidden = step !== 1;
  syncStatusVisibility();
  panels.forEach((panel) => {
    panel.hidden = Number(panel.dataset.bookingStep) !== step;
  });
  indicators.forEach((indicator) => {
    const value = Number(indicator.dataset.stepIndicator);
    indicator.classList.toggle('is-active', value === step);
    indicator.classList.toggle('is-complete', value < step);
    // 目前步驟不能只靠 class 的顏色表達，輔助科技讀 aria-current。
    if (value === step) indicator.setAttribute('aria-current', 'step');
    else indicator.removeAttribute('aria-current');
  });
  // D7：手機二、三步以這行取代被收起的步驟列；桌機以 CSS 隱藏。
  progress.textContent = step > 1 ? `第 ${step} 步，共 3 步` : '';
  if (step === 3) void fillContact();
  const panel = document.querySelector(`[data-booking-step="${step}"]`);
  if (scroll && panel !== null) {
    // F-W12-13：卡片上緣停在頁首底（手機二、三步沒有頁首時是視窗頂）下方 1.25rem。
    // 自己量、自己捲：WebKit 不一定理 scroll-padding，各瀏覽器的空隙才會一致。
    const style = getComputedStyle(header);
    const headerBottom =
      style.position === 'sticky'
        ? parseFloat(style.top) + header.getBoundingClientRect().height
        : 0;
    const want =
      headerBottom +
      1.25 * parseFloat(getComputedStyle(document.documentElement).fontSize);
    const top = panel.getBoundingClientRect().top;
    if (top < want || top > window.innerHeight * 0.72)
      window.scrollTo({
        top: window.scrollY + top - want,
        behavior: behavior ?? scrollBehavior()
      });
  }
  if (!focusHeading || panel === null) return;
  // 換步驟後把鍵盤焦點帶到新步驟的標題，鍵盤與報讀使用者才不會停在原地。
  const heading = document.getElementById(
    panel.getAttribute('aria-labelledby') ?? ''
  );
  if (heading !== null) {
    heading.setAttribute('tabindex', '-1');
    heading.focus({ preventScroll: true });
  }
}

function showBookingResult() {
  // 結果頁不是第三步。手機版靠 data-booking-flow-step 把頁首、公告與步驟列收起來，
  // 只留當下操作；成功畫面沒有「當下操作」，卻會沿用最後一次 showStep(3) 留下的
  // 標記，於是頁首連同「查詢／取消回診」在 375px 一起消失，患者剛訂完就找不到
  // 取消入口，只能重新整理。改成獨立的結果標記，讓那三條規則不再命中。
  document.body.dataset.bookingFlowStep = 'result';
  followHistory();
  elements['patient-hero'].hidden = true;
  elements['patient-step-title'].removeAttribute('hidden');
  panels.forEach((panel) => {
    panel.hidden = true;
  });
  indicators.forEach((indicator) => {
    indicator.classList.remove('is-active');
    indicator.classList.add('is-complete');
    indicator.removeAttribute('aria-current');
  });
  bookingResultPanel.hidden = false;
  elements['booking-complete-heading'].setAttribute('tabindex', '-1');
  elements['booking-complete-heading'].focus({ preventScroll: true });
  scrollToElement(bookingResultPanel, 'start', header);
}

function latestFollowUp() {
  const patientId = myPatientId();
  if (patientId === undefined) return undefined;
  return [...state.followUps]
    .reverse()
    .find(
      (item) =>
        item.patientId === patientId &&
        item.status === 'required' &&
        item.scheduledAppointmentId === undefined
    );
}

// 2026-11-15：頁尾改成和頁首資訊卡同樣的兩行：連續且時段相同的星期合併成「週三至週五」，
// 不再逐日重複，也不帶「門診時間：」前綴（上方 <h2> 已經是這個標題）。
function clinicHoursSummary() {
  const days = [...state.schedule.weeklyAvailability]
    .sort((left, right) => left.weekday - right.weekday)
    .map((entry) => ({
      weekday: entry.weekday,
      hours: entry.intervals
        .map(
          (interval) => `${interval.startLocalTime}–${interval.endLocalTime}`
        )
        .join('、')
    }));
  const groups = [];
  for (const day of days) {
    const last = groups.at(-1);
    if (
      last !== undefined &&
      last.hours === day.hours &&
      last.end + 1 === day.weekday
    )
      last.end = day.weekday;
    else
      groups.push({ start: day.weekday, end: day.weekday, hours: day.hours });
  }
  const lines = groups.map(
    (group) =>
      `${WEEKDAY_LABELS[group.start]}${
        group.end > group.start ? `至${WEEKDAY_LABELS[group.end]}` : ''
      } ${group.hours}`
  );
  return lines.length > 0 ? lines.join('\n') : '目前未開放門診時間';
}

function renderHours() {
  const summary = clinicHoursSummary();
  // 標題下方的資訊卡和頁尾用同一份已發布的時間（P31）；HTML 裡的字只是還沒載入時的後備。
  const card = document.querySelector('.booking-facts li');
  card.querySelectorAll('span').forEach((line) => line.remove());
  for (const line of summary.split('\n'))
    card.append(
      Object.assign(document.createElement('span'), { textContent: line })
    );
  if (elements['patient-hours-footer'] !== undefined) {
    // F-W12-22: each time range is a nowrap span; the separator stays breakable.
    const footer = elements['patient-hours-footer'];
    footer.replaceChildren();
    summary.split('\n').forEach((line, index) => {
      if (index > 0) footer.append('\n');
      const cut = line.lastIndexOf(' ') + 1;
      footer.append(line.slice(0, cut));
      line
        .slice(cut)
        .split('、')
        .forEach((range, i) => {
          if (i > 0) footer.append('、');
          const span = document.createElement('span');
          span.className = 'hours-range';
          span.textContent = range;
          footer.append(span);
        });
    });
  }
}

function renderWorkspace() {
  const a = state.workspace.announcement;
  elements['patient-announcement'].hidden = a.status !== 'published';
  elements['patient-announcement'].innerHTML = assertRenderable(
    a.status === 'published'
      ? `<div><strong>${escapeHtml(a.title)}：</strong><span>${escapeHtml(apiMode && a.body === DEFAULT_ANNOUNCEMENT_BODY ? API_STORAGE_NOTICE.announcement : a.body)}</span></div>`
      : ''
  );
  const active = state.maintenanceActive === true;
  elements['patient-maintenance'].hidden = !active;
  elements['patient-booking-app'].hidden = active;
  if (active) {
    elements['patient-booking-app'].setAttribute('inert', '');
    elements['patient-booking-app'].setAttribute('aria-hidden', 'true');
    const m = state.workspace.maintenance;
    elements['maintenance-page-title'].textContent = m.title;
    elements['maintenance-page-body'].textContent = m.body;
    elements['maintenance-page-resume'].textContent = m.resumeAt
      ? `預計恢復：${m.resumeAt.replace('T', ' ')}（台北時間）`
      : '恢復時間尚待診所確認。';
    if (!maintenanceWasActive) {
      elements['maintenance-page-title'].setAttribute('tabindex', '-1');
      elements['maintenance-page-title'].focus({ preventScroll: true });
    }
  } else {
    elements['patient-booking-app'].removeAttribute('inert');
    elements['patient-booking-app'].removeAttribute('aria-hidden');
  }
  maintenanceWasActive = active;
  scheduleMaintenanceResume();
}

function scheduleMaintenanceResume() {
  if (maintenanceResumeTimer !== undefined)
    window.clearTimeout(maintenanceResumeTimer);
  maintenanceResumeTimer = undefined;
  const resumeAt = state.workspace.maintenance.resumeAt;
  if (!state.maintenanceActive || !resumeAt) return;
  const delay = new Date(`${resumeAt}:00+08:00`).getTime() - Date.now();
  if (!Number.isFinite(delay) || delay <= 0) return;
  maintenanceResumeTimer = window.setTimeout(
    async () => {
      await requestPatientState();
    },
    Math.min(delay + 50, 2_147_000_000)
  );
}

// 狀態在按鈕外，兩顆按鈕共用 aria-describedby（P1b/P2）。
function renderFollowUpChoice() {
  const followUp = apiMode ? undefined : latestFollowUp();
  elements['booking-initial-again'].toggleAttribute(
    'hidden',
    !apiMode || !verifiedReturnBooking
  );
  if (apiMode && !verifiedReturnBooking) {
    // 行數與 patient.html 的載入說明相同，資料到達時不位移（CLS）；
    // 「已經約好的回診…」那句固定寫在 patient.html。
    elements['follow-up-choice-status'].textContent =
      '醫師請您回診？按「回診」，輸入電話與生日，就能選時段預約。';
    return;
  }
  elements['follow-up-choice-status'].textContent =
    followUp === undefined && !verifiedReturnBooking
      ? '回診狀態：目前沒有可預約的回診。醫師看診後若安排回診，這裡會自動開放。'
      : followUp === undefined
        ? `回診狀態：已確認回診身分，這次請改約回診；${apiMode ? '要約初診請按「改約初診」' : '初診暫不開放'}。`
        : `回診狀態：醫師已登錄回診指示（建議 ${followUp.dueDate}${followUp.dueTime ? ` ${followUp.dueTime}` : ''}），這次請改約回診；初診暫不開放。`;
}

function renderServices() {
  elements['patient-services'].innerHTML = assertRenderable(
    PATIENT_SERVICES.map(
      (service) =>
        `<button class="service-choice${service.id === selectedServiceId ? ' is-selected' : ''}" type="button" data-service="${escapeHtml(service.id)}" aria-pressed="${service.id === selectedServiceId}"${dataReady || stateReadPending ? '' : ' disabled'}><strong>${escapeHtml(service.label)}</strong><span>${escapeHtml(service.note)}</span>${service.id === selectedServiceId ? spriteIcon('check') : ''}</button>`
    ).join('')
  );
}

// P2：已確認需回診者停用初診；資料載入前掛號別按鈕一律禁用（看診項目只在讀取中可先選，讀取失敗就停用）。
function bookingTypeAvailability() {
  if (state === undefined) return { initial: true, follow_up: true };
  if (apiMode) return { initial: !verifiedReturnBooking, follow_up: true };
  const hasFollowUp =
    latestFollowUp() !== undefined || verifiedReturnBooking === true;
  return { initial: !hasFollowUp, follow_up: hasFollowUp };
}

function syncSelectedBookingType() {
  if (!dataReady) return;
  const available = bookingTypeAvailability();
  if (available[selectedBookingType]) return;
  const fallback = Object.keys(available).find((kind) => available[kind]);
  if (fallback !== undefined) selectedBookingType = fallback;
}

// 選取狀態不能只靠顏色：is-selected 之外同步 aria-pressed。
function renderBookingTypeButtons() {
  const available = bookingTypeAvailability();
  document.querySelectorAll('[data-booking-type]').forEach((button) => {
    const kind = button.dataset.bookingType;
    const selected = kind === selectedBookingType;
    button.classList.toggle('is-selected', selected);
    button.setAttribute('aria-pressed', String(selected));
    button.lastElementChild.toggleAttribute('hidden', !selected);
    // 資料還沒到就按，處理器會去讀還不存在的時段。停用比讓它安靜失敗誠實。
    // 資料到齊後改由回診狀態決定：兩顆之中永遠只有一顆可按，理由寫在
    // #follow-up-choice-status，兩顆都以 aria-describedby 指向它。
    button.disabled = !dataReady || !available[kind];
  });
}

// 「關於這次門診」的可複選標籤。選項是常數，畫一次就好——重畫會清掉使用者
// 已經勾好的選擇。
function renderPatientTags() {
  // 線上預約不存這一項（診所看不到），整欄不顯示；想說的寫在備註。
  if (apiMode) {
    elements['patient-request-tags'].parentElement.hidden = true;
    return;
  }
  elements['patient-request-tags'].innerHTML = assertRenderable(
    renderTagOptions(PATIENT_REQUEST_TAGS, [], { data: 'data-request-tag' })
  );
}

// 聯絡區塊（圖示與連結）在第 3 步與取消窗口截止卡才用到，延後載入。
let contactModule;
async function fillContact() {
  let module;
  try {
    module = contactModule ??= await import('./modules/patient-contact.js');
  } catch {
    // 模組載不到時至少留下可撥的電話。
  }
  const call = `<a class="button button-primary" href="${escapeHtml(CLINIC.phoneHref)}">來電 ${escapeHtml(CLINIC.phoneDisplay)}</a>`;
  elements['patient-contact-options'].innerHTML = assertRenderable(
    module?.contactOptionsHtml() ?? call
  );
  for (const box of elements['booking-lookup-results'].querySelectorAll(
    '[data-contact-fallback]'
  ))
    box.innerHTML = assertRenderable(module?.cancellationContactHtml() ?? call);
}

function checkedTagIds(containerId, attribute) {
  return [
    ...elements[containerId].querySelectorAll(`[${attribute}]:checked`)
  ].map((input) => input.getAttribute(attribute));
}

function availableSlots(all) {
  if (!dataReady) return [];
  return state.slots
    .filter(
      (slot) =>
        (all || slot.reservationId === undefined) &&
        slot.kind === selectedBookingType &&
        isUpcomingSlot(slot)
    )
    .sort((left, right) =>
      String(left.startsAt).localeCompare(String(right.startsAt))
    );
}

function renderDayGroup(group) {
  const periods = [
    { label: '上午', accepts: (hour) => hour < 12 },
    { label: '下午', accepts: (hour) => hour >= 12 && hour < 18 },
    { label: '晚上', accepts: (hour) => hour >= 18 }
  ];
  return periods
    .map(({ label, accepts }) => {
      const slots = group.slots.filter((slot) =>
        accepts(Number(formatTime(slot.startsAt).slice(0, 2)))
      );
      if (slots.length === 0) return '';
      const buttons = slots
        .map((slot) => {
          const selected = slot.id === selectedSlotId;
          return `<button class="slot-chip${selected ? ' is-selected' : ''}" type="button" data-patient-slot="${escapeHtml(slot.id)}" aria-pressed="${selected}">${escapeHtml(formatTime(slot.startsAt))}${selected ? spriteIcon('check') : ''}</button>`;
        })
        .join('');
      return `<section class="slot-period" aria-label="${label}時段"><h4>${label}</h4><div class="slot-chip-row">${buttons}</div></section>`;
    })
    .join('');
}

function monthLabel(monthKey) {
  const [year, month] = monthKey.split('-');
  return `${year} 年 ${Number(month)} 月`;
}

// 星期一排最前面。
const weekdayOf = (dateKey) =>
  (new Date(`${dateKey}T12:00:00Z`).getUTCDay() + 6) % 7;

function renderSlots() {
  const slotBox = /** @type {HTMLElement} */ (elements['patient-slots']);
  slotBox.style.minHeight = '';
  const slots = availableSlots();

  const groups = groupSlotsByDate(slots);

  if (groups.length === 0) {
    activeSlotDate = undefined;
    activeSlotMonth = undefined;
    elements['patient-slot-months'].replaceChildren();
    elements['patient-slot-dates'].replaceChildren();
    if (apiMode && !dataReady) {
      elements['active-slot-date-label'].textContent = stateReadPending
        ? '正在更新診所預約資料'
        : '暫時無法載入可預約日期';
      elements['patient-slots'].textContent = stateReadPending
        ? '正在載入診所預約資料。'
        : '無法載入門診時段，請按「重試」重新載入。';
    } else if (state.slotsUnread) {
      // 清單是空的，但那是沒讀到，不是沒有時段。
      elements['active-slot-date-label'].textContent = '暫時無法載入可預約日期';
      const note = document.createElement('p');
      setText(note, `時段讀不到，請重試或來電 ${CLINIC.phoneDisplay}。`);
      addRetry(note, async () => {
        await requestPatientState({ retry: true });
        document
          .getElementById('slot-choice-heading')
          .focus({ preventScroll: true });
      });
      slotBox.replaceChildren(note);
    } else {
      elements['active-slot-date-label'].textContent = '目前沒有可預約日期';
      elements['patient-slots'].innerHTML = assertRenderable(
        emptyState(
          '目前沒有可預約時段',
          '診所發布新的營業時間後，時段會自動更新。'
        )
      );
    }
    return;
  }

  const months = [...new Set(groups.map((group) => group.key.slice(0, 7)))];
  if (!months.includes(activeSlotMonth)) {
    const selectedMonth = activeSlotDate?.slice(0, 7);
    activeSlotMonth = months.includes(selectedMonth)
      ? selectedMonth
      : months[0];
  }
  const monthGroups = groups.filter((group) =>
    group.key.startsWith(activeSlotMonth)
  );
  if (!monthGroups.some((group) => group.key === activeSlotDate))
    activeSlotDate = monthGroups[0].key;
  elements['patient-slot-months'].innerHTML = assertRenderable(
    months
      .map((month) => {
        const selected = month === activeSlotMonth;
        return `<button class="patient-slot-month" type="button" role="tab" data-slot-month="${escapeHtml(month)}" aria-label="${escapeHtml(monthLabel(month))}" aria-selected="${selected}" tabindex="${selected ? '0' : '-1'}">${Number(month.slice(5))} 月</button>`;
      })
      .join('')
  );
  elements['patient-slot-dates'].innerHTML = assertRenderable(
    monthGroups
      .map((group) => {
        const selected = group.key === activeSlotDate;
        const left = group.slots.length;
        return `<button class="patient-slot-date" type="button" role="tab" data-slot-date="${escapeHtml(group.key)}" aria-label="${escapeHtml(group.label)}，${group.slots.length} 個時段" aria-selected="${selected}" tabindex="${selected ? '0' : '-1'}"><strong>${Number(group.key.slice(8))}</strong>${selected ? spriteIcon('check') : ''}${left > 2 ? '' : `<small>剩 ${left}</small>`}</button>`;
      })
      .join('')
  );
  // 排成月曆：只列有開診的星期幾，同一個星期幾在同一直欄，一週一列。
  const dates = /** @type {HTMLElement} */ (elements['patient-slot-dates']);
  const weekdays = [
    ...new Set(monthGroups.map((group) => weekdayOf(group.key)))
  ].sort();
  dates.style.gridTemplateColumns = `repeat(${weekdays.length}, minmax(1.75rem, 8.5rem))`;
  const weekOf = (key) =>
    Math.floor((Number(key.slice(8)) + 6 - weekdayOf(key)) / 7);
  monthGroups.forEach(({ key }, index) => {
    /** @type {HTMLElement} */ (dates.children[index]).style.gridArea =
      `${weekOf(key) - weekOf(monthGroups[0].key) + 2} / ${weekdays.indexOf(weekdayOf(key)) + 1}`;
  });
  dates.insertAdjacentHTML(
    'afterbegin',
    assertRenderable(
      weekdays
        .map(
          (day) =>
            `<span aria-hidden="true">${escapeHtml(WEEKDAY_LABELS[(day + 1) % 7])}</span>`
        )
        .join('')
    )
  );
  const active = groups.find((group) => group.key === activeSlotDate);
  elements['active-slot-date-label'].textContent =
    `${active.label} · ${active.slots.length} 個可預約時段`;
  elements['patient-slots'].innerHTML = assertRenderable(
    renderDayGroup(active)
  );
}

function selectedService() {
  return PATIENT_SERVICES.find((service) => service.id === selectedServiceId);
}

function renderConfirmation() {
  const slot = state.slots.find((item) => item.id === selectedSlotId);
  if (slot === undefined) {
    elements['booking-confirmation-summary'].textContent =
      '尚未選擇有效時段，請返回上一步重新選擇。';
    return;
  }
  // 「·」前面用不換行空格：放大字折行時「·」黏在前一段後面，不會出現在行首（畫面
  // 驗收 12/18）。
  const dot = '\u00a0· ';
  elements['booking-confirmation-summary'].innerHTML = assertRenderable(
    `${escapeHtml([CLINIC.name, BOOKING_KIND_LABELS[selectedBookingType], selectedService()?.label ?? ''].join(dot))}${dot}${whenHtml(slot.startsAt)}`
  );
  updateSubmitState();
}

const NATIONALITY_INPUTS = [
  'patient-nationality-domestic',
  'patient-nationality-foreign'
];

const formFields = [
  'patient-name',
  'patient-phone',
  'patient-birth-month',
  'patient-birth-day',
  ...NATIONALITY_INPUTS
];

// 月、日兩格拼成 domain 認得的 `--MM-DD`（XSD gMonthDay）。只填一半一律回空字串，
// 讓 domain 報 `required`——使用者沒有填錯，是還沒填完。
function monthDayValue(monthId, dayId) {
  const pad = (value) => (value.length === 1 ? `0${value}` : value);
  const month = elements[monthId].value.trim();
  const day = elements[dayId].value.trim();
  if (month === '' || day === '') return '';
  return `--${pad(month)}-${pad(day)}`;
}

function nationalityValue() {
  const checked = NATIONALITY_INPUTS.find((id) => elements[id].checked);
  return checked === undefined ? '' : elements[checked].value;
}

function patientInput() {
  return {
    name: elements['patient-name'].value,
    phone: elements['patient-phone'].value,
    birthDate: monthDayValue('patient-birth-month', 'patient-birth-day'),
    nationality: nationalityValue()
  };
}

// domain 的欄位名 → 畫面上「該把錯誤放哪裡、焦點帶到哪裡」。生日兩格只有一則
// 錯誤，掛在分組下方，焦點帶到月份；國籍的焦點帶到第一個選項。
const FIELD_UI = {
  name: { input: 'patient-name', error: 'patient-name-error' },
  phone: { input: 'patient-phone', error: 'patient-phone-error' },
  birthDate: { input: 'patient-birth-month', error: 'patient-birth-error' },
  nationality: {
    input: 'patient-nationality-domestic',
    error: 'patient-nationality-error'
  }
};

const FIELD_INPUTS = {
  birthDate: ['patient-birth-month', 'patient-birth-day'],
  nationality: NATIONALITY_INPUTS
};

function fieldUi(field) {
  return FIELD_UI[field];
}

// 只對「使用者已經離開過」的欄位顯示錯誤，避免一進表單就滿江紅。
const touched = new Set();

function showFieldErrors(only = touched) {
  const input = patientInput();
  const errors = fieldErrors(input);
  // 已經看到國籍那一題（或按了送出）才提醒，填電話的當下不先標紅。
  const early = phoneBeforeNationality(input.phone, input.nationality);
  if (
    errors.phone === undefined &&
    early !== undefined &&
    NATIONALITY_INPUTS.some((id) => only.has(id))
  )
    errors.phone = early;
  // 先清空所有錯誤位置再逐一填，避免上一輪的紅字留在已經改好的欄位上。
  for (const { error: id } of Object.values(FIELD_UI)) {
    elements[id].textContent = '';
    elements[id].hidden = true;
  }
  for (const id of formFields) {
    elements[id].setAttribute('aria-invalid', 'false');
    elements[id].closest('label')?.classList.remove('has-error');
  }

  for (const [field, message] of Object.entries(errors)) {
    const ui = fieldUi(field);
    if (ui === undefined) continue;
    // 由多個控制項組成的欄位（生日兩格、國籍兩個選項）只要有一個被造訪過，
    // 就算這個邏輯欄位已經被造訪。
    const seen = (FIELD_INPUTS[field] ?? [ui.input]).some((id) => only.has(id));
    if (!seen) continue;
    elements[ui.error].textContent = message;
    elements[ui.error].hidden = false;
    elements[ui.input].setAttribute('aria-invalid', 'true');
    elements[ui.input].closest('label')?.classList.add('has-error');
  }
  // 填之前就說要哪種號碼；已經有紅字時不重複。放在這裡，按送出一次標出所有錯誤時
  // 也會跟著清掉（盲測 12/18：灰色提示和紅字同時出現）。
  elements['patient-phone-hint'].textContent =
    phoneHint(input.nationality) ||
    (elements['patient-phone-error'].hidden
      ? '請填 09 開頭的手機，例如 0912345678。'
      : '');
  // 照表單由上而下的順序交回：送出時焦點落在第一個有錯的欄位。電話的提醒是後補的，
  // 不重排會排到生日、國籍後面，焦點就跳過上面已經紅了的電話。
  return {
    ...Object.fromEntries(
      Object.keys(FIELD_UI)
        .filter((field) => errors[field] !== undefined)
        .map((field) => [field, errors[field]])
    ),
    ...errors
  };
}

// 送出鈕刻意保持可按。停用的按鈕不會說明「為什麼不能按」，使用者只能自己猜；
// 改為按下後把問題逐欄指出來，並把焦點帶到第一個要修正的地方。
function updateSubmitState() {
  const problems = Object.keys(showFieldErrors()).length > 0;
  const notice = elements['patient-submit-status'].textContent;
  if (
    !problems &&
    (notice.includes('：有欄位需要修正') ||
      (notice.includes('：請先勾選') &&
        document.querySelector('#synthetic-confirmation:checked')))
  ) {
    if (unsureSends.size === 0) clearMessage('patient-submit-status');
    else message(EARLIER_SEND, 'error', 'patient-submit-status');
  }
  elements['booking-contact-summary'].toggleAttribute(
    'hidden',
    !hasReturnSession()
  );
}

// 日期與時間各是一整塊（.when）：放不下就整塊換到下一行；比整行還寬時（放大文字）
// 才在小塊之間換行，「2026年」「12月3日」「星期四」「12:00」本身不斷開。
const piece = (text) => `<span>${escapeHtml(text)}</span>`;
const whenHtml = (startsAt) => {
  const [date, weekday = ''] = formatFullDate(startsAt).split(' ');
  const year = date.indexOf('年') + 1;
  return `<span class="when">${piece(date.slice(0, year))}<wbr>${piece(date.slice(year))} ${piece(weekday)}</span> <span class="when">${piece(formatTime(startsAt))}<wbr>${piece('（台北時間）')}</span>`;
};

// 確認句寫出原時段與項目，患者才知道動的是哪一筆。
// 「12月3日（四）12:00」；確認句用這個，不用「 · 」。
const shortWhen = (startsAt) =>
  `${formatFullDate(startsAt)
    .replace(/^\d+年/, '')
    .replace(/ 星期(.)$/, '（$1）')} ${formatTime(startsAt)}`;
const original = (appointment) =>
  `${shortWhen(appointment.startsAt)} 的${BOOKING_KIND_LABELS[appointment.bookingKind] ?? ''}${appointment.itemLabel ? `（${appointment.itemLabel}）` : ''}`;
// 對外只給可照唸的 4 碼英數（去掉底線等符號、大寫），不露出內部 id 的樣子。
const codeLabel = (id) =>
  `預約末碼 ${id
    .replace(/[^a-z0-9]/gi, '')
    .slice(-4)
    .toUpperCase()}`;
// 已取消不能留著打勾圖示：換成圈叉。同一狀態重畫（改期）不換，描繪動畫不重播。
const TICK_ICON =
  '<svg viewBox="0 0 24 24"><path d="M20.2 10.2A8.5 8.5 0 1 1 15.5 4.3"/><path d="m8.5 11.5 3.3 3.3L20.5 6"/></svg>';
const CANCELLED_ICON =
  '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="m9 9 6 6M15 9l-6 6"/></svg>';
function setComplete(heading, description = '', cancelled = false) {
  if (bookingResultPanel.hasAttribute('data-cancelled') !== cancelled) {
    elements['booking-complete-mark'].innerHTML = assertRenderable(
      cancelled ? CANCELLED_ICON : TICK_ICON
    );
    bookingResultPanel.toggleAttribute('data-cancelled', cancelled);
  }
  elements['booking-complete-heading'].textContent = heading;
  elements['booking-complete-description'].textContent = description;
  elements['booking-complete-description'].hidden = !description;
  elements['book-another'].textContent = '重新預約';
}

// 完成頁以日期時間為主；初診不能在網頁更改或取消，另寫來電說明。
function showBookingCreated(startsAt, kind) {
  // 用回診身分約的，表單上沒有姓名可寫。
  const name = hasReturnSession() ? '' : patientInput().name.trim();
  const initial = kind === 'initial';
  setComplete('預約已建立');
  elements['booking-complete-phone'].hidden = !initial;
  elements['booking-result-manage'].hidden = initial;
  // 剛約好的人想改時間會誤按「重新預約」，所以寫明是替別人約。
  elements['book-another'].textContent = '幫其他人預約';
  elements['booking-result'].innerHTML = assertRenderable(
    `<strong>${whenHtml(startsAt)}</strong><dl>${name ? `<dt>姓名</dt><dd>${escapeHtml(name)}</dd>` : ''}<dt>地址</dt><dd>${escapeHtml(CLINIC.address)}</dd></dl><p>看診請攜帶健保卡；未攜帶者本次看診須全額自費。</p>`
  );
  message(`預約已建立：${shortWhen(startsAt)}。`, 'success');
}

function renderAll() {
  renderWorkspace();
  renderHours();
  // 維護期間不重畫或重新初始化實際流程；若使用者正在填表，由 inert + hidden
  // 完整隔離並保留原狀，直到自動恢復或另一分頁解除維護後再繼續。
  if (state.maintenanceActive) return;
  renderFollowUpChoice();
  syncSelectedBookingType();
  renderBookingTypeButtons();
  renderServices();
  renderSlots();
  if (document.body.dataset.bookingFlowStep === '3') renderConfirmation();
}

function stateReadStatusAnchor() {
  const step = document.body.dataset.bookingFlowStep;
  if (step === '3') return 'patient-submit-status';
  return step === '2' ? 'patient-read-status' : undefined;
}

const loadFailure = (error) =>
  `無法載入診所預約資料：${userErrorMessage(error).replace(/。$/, '')}。請重試或來電 ${CLINIC.phoneDisplay}。`;

async function requestPatientState({ retry = false } = {}) {
  if (bookingSubmissionPending) return undefined;
  if (client === undefined) {
    if (retry) location.reload();
    return undefined;
  }
  const generation = ++stateReadGeneration;
  if (apiMode) {
    stateReadPending = true;
    dataReady = false;
    selectedSlotId = undefined;
    if (state !== undefined) {
      state = { ...state, slots: [], appointments: [] };
      renderAll();
    } else renderServices();
    if (retry) message('正在重新載入診所預約資料。', 'info');
  }

  try {
    const loaded = await client.request('/state');
    if (generation !== stateReadGeneration) return undefined;
    state = loaded;
    stateReadPending = false;
    dataReady = true;
    const waiting = serviceWait;
    stopServiceWait();
    elements['booking-fallback'].hidden = true;
    // 正在約初診（留有進度）的人不需要回診身分：過期的已移除，照常接回進度。
    if (state.returnSessionExpired === true && readSession('bookingProgress'))
      state.returnSessionExpired = false;
    if (state.returnSessionExpired === true && !currentReturnSession()) {
      recoverExpiredReturnSession();

      return state;
    }
    renderAll();
    if (waiting !== undefined && !state.maintenanceActive) goToSlots();
    else if (apiMode && retry) message('已重新載入診所預約資料。', 'success');
    if (retry && !state.maintenanceActive)
      void restoreProgress().catch(() => {});
    return state;
  } catch (error) {
    if (generation !== stateReadGeneration) return undefined;
    stateReadPending = false;
    // 保留 serviceWait：按「重試」成功後要接著走到選時段；只停掉 10 秒計時器。
    window.clearTimeout(serviceWait);
    elements['booking-fallback'].hidden = true;
    if (!apiMode) throw error;
    dataReady = false;
    if (state !== undefined) {
      state = { ...state, slots: [], appointments: [] };
      renderAll();
    } else {
      renderBookingTypeButtons();
      renderServices();
      renderSlots();
      elements['follow-up-choice-status'].textContent =
        '暫時無法確認回診狀態，請重試或來電。';
    }
    message(loadFailure(error), 'error', stateReadStatusAnchor(), () =>
      requestPatientState({ retry: true })
    );
    return undefined;
  }
}

document.querySelectorAll('[data-booking-type]').forEach((button) =>
  button.addEventListener('click', () => {
    if (bookingSubmissionPending) return;
    const type = button.dataset.bookingType;
    if (type === 'follow_up') {
      if (isInternalTestBookingEnabled()) {
        openBookingManagement(button, '確認回診身分');
        message(
          '請輸入電話與生日，確認回診身分。',
          'info',
          'booking-lookup-status'
        );
        return;
      }
      if (latestFollowUp() === undefined) {
        message('目前沒有已由醫師確認、且尚未安排的回診需求。', 'error');
        return;
      }
    }
    if (carriedReturnContact && type !== 'follow_up') clearReturnContact();
    selectedBookingType = type;
    // 換看診類型等於換一批時段，回到該類型的第一個可預約日期。
    activeSlotDate = undefined;
    activeSlotMonth = undefined;
    renderBookingTypeButtons();
    renderSlots();
    message(
      `已選擇${BOOKING_KIND_LABELS[type]}，請接著選擇看診項目。`,
      'success'
    );
  })
);

// 時段還在讀取時也能先選項目：立刻顯示已選，資料到齊後自動接著走下一步；
// 期間改選以最後一次為準，超過 10 秒仍沒好就請患者重試或來電。
function stopServiceWait() {
  window.clearTimeout(serviceWait);
  serviceWait = undefined;
}
function goToSlots(behavior) {
  renderSlots();
  showStep(2, { behavior });
  message('請選擇看診時段。', 'success');
}
elements['patient-services'].addEventListener('click', (event) => {
  if (bookingSubmissionPending) return;
  const button = event.target.closest('[data-service]');
  if (button === null) return;
  selectedServiceId = button.dataset.service;
  renderServices();
  const behavior = instantIfKeyboard(event);
  if (dataReady) return goToSlots(behavior);
  // 重畫換掉了剛按的那顆，焦點留在新的同一顆上。
  elements['patient-services']
    .querySelector('.is-selected')
    .focus({ preventScroll: true });
  stopServiceWait();
  message('時段讀取中，請稍候。', 'info');
  serviceWait = window.setTimeout(
    () =>
      message(
        `時段讀取較久，請按「重試」，或來電 ${CLINIC.phoneDisplay}。`,
        'error',
        undefined,
        () => requestPatientState({ retry: true })
      ),
    10_000
  );
});

document.querySelectorAll('[data-booking-back]').forEach((button) =>
  button.addEventListener('click', (event) => {
    if (!bookingSubmissionPending)
      showStep(Number(button.dataset.bookingBack), {
        behavior: instantIfKeyboard(event)
      });
  })
);

elements['patient-slots'].addEventListener('click', (event) => {
  if (bookingSubmissionPending) return;
  const button = event.target.closest('[data-patient-slot]');
  if (button === null) return;
  selectedSlotId = button.dataset.patientSlot;
  clearMessage('patient-read-status');
  keepProgress(unsureSends.size ? 0 : '');
  renderSlots();
  renderConfirmation();
  showStep(3, { behavior: instantIfKeyboard(event) });
});

// 日期與月份分頁共用同一組點擊與左右鍵行為。
function bindSlotTabs(id, key, activate) {
  const attr = `data-slot-${key}`;
  const box = elements[id];
  box.addEventListener('click', (event) => {
    const button = event.target.closest(`[${attr}]`);
    if (bookingSubmissionPending || button === null) return;
    const value = button.getAttribute(attr);
    activate(value);
    // 整排重畫過，焦點還給同一顆，鍵盤使用者才不會失去位置。
    /** @type {HTMLElement | null} */ (
      box.querySelector(`[${attr}="${value}"]`)
    )?.focus({ preventScroll: true });
  });
  box.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    const tabs = [...box.querySelectorAll(`[${attr}]`)];
    const current = tabs.indexOf(document.activeElement);
    if (current === -1) return;
    event.preventDefault();
    const offset = event.key === 'ArrowRight' ? 1 : -1;
    const value =
      tabs[(current + offset + tabs.length) % tabs.length].getAttribute(attr);
    activate(value);
    box.querySelector(`[${attr}="${value}"]`)?.focus();
  });
}
bindSlotTabs('patient-slot-dates', 'date', (value) => {
  activeSlotDate = value;
  renderSlots();
});
bindSlotTabs('patient-slot-months', 'month', (value) => {
  activeSlotMonth = value;
  activeSlotDate = undefined;
  // 日期列回到最前面，看得到選中的那天；時段比較少的月份先留著原本的高度，
  // 月份按鈕才不會從手指下移開。
  elements['patient-slot-dates'].scrollLeft = 0;
  const slots = /** @type {HTMLElement} */ (elements['patient-slots']);
  const height = slots.offsetHeight;
  renderSlots();
  slots.style.minHeight = `${height}px`;
});

for (const field of [...formFields, 'synthetic-confirmation'])
  elements[field].addEventListener('input', updateSubmitState);

// 告知入口是真的 `<a href="/privacy">`：沒有 JavaScript 時它仍然是一條走得到
// 完整告知的路（個資法要的是蒐集**前**告知，不是「有腳本才告知」）。有腳本時
// 才攔下來就地展開，讓讀完的人回到填到一半的表單。
// 修飾鍵與中鍵不攔：使用者要另開分頁是他的選擇。
elements['open-privacy-policy'].addEventListener('click', (event) => {
  if (bookingSubmissionPending) {
    event.preventDefault();
    return;
  }
  if (
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  )
    return;
  event.preventDefault();
  void openPolicyDialog().catch(() => {
    window.location.assign(elements['open-privacy-policy'].href);
  });
});

elements['synthetic-confirmation'].addEventListener('change', () => {
  if (elements['synthetic-confirmation'].checked) {
    elements['synthetic-confirmation-error'].hidden = true;
    elements['synthetic-confirmation-error'].textContent = '';
  }
  updateSubmitState();
});
// 離開欄位才提示該欄錯誤（on-blur）；輸入中只更新送出按鈕，避免邊打邊被罵。
for (const field of formFields)
  elements[field].addEventListener('blur', () => {
    touched.add(field);
    updateSubmitState();
  });
// 電話的規則與提示看國籍，選了就更新，不等離開欄位。
for (const id of NATIONALITY_INPUTS)
  elements[id].addEventListener('change', updateSubmitState);

function readSession(key) {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}
const currentReturnSession = () => readSession('itrs');

// Every lookup (even invalid), restart or new intake begins a new UI context.
function capturePatientContext(withReturnSession = false) {
  return {
    generation: patientContextGeneration,
    session: withReturnSession ? currentReturnSession() : undefined
  };
}

function samePatientGeneration(context) {
  return !context || context.generation === patientContextGeneration;
}

function currentPatientContext(context) {
  return (
    samePatientGeneration(context) &&
    (context?.session === undefined ||
      context.session === currentReturnSession())
  );
}

function resetManagedContext() {
  patientContextGeneration += 1;
  managedAppointments = [];
  lastLookupVerification = undefined;
  returnInvite = undefined;
  renderManagedAppointments();
}

// Lock both actions through refresh, including rerenders of the same context.
function managedOperationPending(id) {
  return pendingManagedOperations.has(patientContextGeneration + ':' + id);
}

function lockManagedOperation(context, id) {
  const key = context.generation + ':' + id;
  if (pendingManagedOperations.has(key)) return;
  pendingManagedOperations.add(key);
  renderManagedAppointments();
  return () => {
    pendingManagedOperations.delete(key);
    if (currentPatientContext(context)) renderManagedAppointments();
  };
}

function hasReturnSession() {
  return selectedBookingType === 'follow_up' && Boolean(currentReturnSession());
}

const CONTENT_CHANGED = 'CONTENT_CHANGED';
elements['patient-booking-form'].addEventListener('submit', async (event) => {
  event.preventDefault();
  if (bookingSubmissionPending) return;
  if (apiMode && selectedBookingType === 'follow_up' && !hasReturnSession()) {
    recoverExpiredReturnSession();
    return;
  }
  if (apiMode && (!dataReady || selectedSlotId === undefined)) {
    message(
      notSent('未送出預約', '請重新載入門診時段後再選擇。'),
      'error',
      'patient-submit-status',
      () => requestPatientState({ retry: true })
    );
    return;
  }
  const reuseReturn = hasReturnSession();
  if (!reuseReturn) {
    // 送出時把每一欄都視為已造訪，錯誤一次講完，並把焦點帶到第一個問題欄位。
    for (const field of formFields) touched.add(field);
    const errors = showFieldErrors();
    const [firstProblem] = Object.keys(errors);
    if (firstProblem !== undefined) {
      const target = elements[fieldUi(firstProblem).input];
      target.focus({ preventScroll: true });
      scrollToElement(target, 'center', header);
      message(
        notSent('尚未送出', '有欄位需要修正，請看欄位下方的提示。'),
        'error',
        'patient-submit-status'
      );
      return;
    }
    if (!elements['synthetic-confirmation'].checked) {
      elements['synthetic-confirmation-error'].textContent = apiMode
        ? API_STORAGE_NOTICE.confirmationError
        : '請勾選此項才能送出：確認資料只保存在這台裝置的瀏覽器。';
      elements['synthetic-confirmation-error'].hidden = false;
      elements['synthetic-confirmation'].focus();
      message(
        notSent('尚未送出', '請先勾選資料保存的確認項目。'),
        'error',
        'patient-submit-status'
      );
      return;
    }
  }

  const submitButton = elements['confirm-patient-booking'];
  if (!reuseReturn) resetManagedContext();
  const context = capturePatientContext(reuseReturn);
  const snapshot = {
    slotId: selectedSlotId,
    bookingKind: selectedBookingType,
    serviceId: selectedServiceId
  };
  const bookingRequest = () => ({
    method: 'POST',
    body: JSON.stringify({
      slotId: selectedSlotId,
      ...(reuseReturn
        ? {}
        : { patient: patientInput(), intake: patientInput() }),
      bookingKind: selectedBookingType,
      // 患者端一次只選一個項目（那一步是兩張大卡片，不是清單）；工作臺的
      // 建立表單才是可複選的（W5）。送出的形狀一致，都是陣列。
      itemIds: [selectedServiceId],
      // 患者自述的欄位（P7／P9）。與櫃台的 noteTags／noteText 分開送，
      // 由 appointment-domain 各自驗證各自的清單。
      requestTags: checkedTagIds('patient-request-tags', 'data-request-tag'),
      patientNote: elements['patient-note'].value,
      origin: 'patient'
    })
  });
  const request = bookingRequest();
  // 這次以外還有結果不明的：再按「重試」不會補到那一筆，不能保證不重複。
  let earlierOpen = false;
  await runUiAction({
    control: submitButton,
    pendingLabel: '送出中…',
    pendingMessage: '正在送出預約，請稍候。',
    anchorId: 'patient-submit-status',
    lockBooking: true,
    context,
    action: () => {
      if (
        bookingRequest().body !== request.body ||
        (!reuseReturn && !elements['synthetic-confirmation'].checked)
      ) {
        throw new Error(CONTENT_CHANGED);
      }
      // 送出後結果不明時，重新整理要接得回同一格（自己佔住的也算）。
      const startedAt = Date.now();
      keepProgress(startedAt);
      const key = JSON.stringify([context.session, request.body]);
      return client.request('/bookings', request).catch((error) => {
        const same = sameSend(key, startedAt);
        earlierOpen = unsureSends.size > (same ? 1 : 0);
        if (!error.retryable) {
          if (same) unsureSends.delete(key);
          if (error.settlesEarlier) unsureSends.delete('');
        } else if (error.reason !== 'OFFLINE')
          // 隔太久的重送是另一個請求：更早那一筆永遠不明，不能再歸零。
          unsureSends.set(
            key,
            same || !unsureSends.has(key) ? startedAt : -Infinity
          );
        // 明確約不到的這一格不必接回；更早那一筆不明的話還是要說。
        if (!error.retryable || !unsureSends.size)
          keepProgress(unsureSends.size ? 0 : undefined);
        throw error;
      });
    },
    onSuccess: async (result) => {
      unsureSends.clear();
      keepProgress();
      if (isContractBooking(result) && result.startsAt !== undefined) {
        const itemLabel =
          PATIENT_SERVICES.find((item) => item.id === snapshot.serviceId)
            ?.label ?? '';
        completedAppointmentId = result.appointmentId;
        completedAppointment = {
          id: result.appointmentId,
          startsAt: result.startsAt,
          kindLabel: BOOKING_KIND_LABELS[snapshot.bookingKind]
        };
        rememberManagedAppointment(
          managedFromContract(result, {
            bookingKind: snapshot.bookingKind,
            itemLabel,
            slotId: snapshot.slotId
          })
        );
        await atMost3s(setCalendarExports(completedAppointment, context));
        if (!currentPatientContext(context)) return;
        showBookingCreated(result.startsAt, snapshot.bookingKind);
        await refreshPublishedGrid(context);
        if (!currentPatientContext(context)) return;
        renderAll();
        showBookingResult();
        clearReturnContact();
        return;
      }
      state = result;
      // A cancelled or no-show appointment keeps its original slotId even
      // after release, so only the live reservation identifies this result.
      const appointment = state.appointments.find(
        (item) => item.slotId === snapshot.slotId && item.status === 'confirmed'
      );
      completedAppointmentId = appointment.id;
      completedAppointment = {
        id: appointment.id,
        startsAt: appointment.startsAt,
        kindLabel: BOOKING_KIND_LABELS[appointment.bookingKind]
      };
      await atMost3s(setCalendarExports(completedAppointment, context));
      if (!currentPatientContext(context)) return;
      rememberPatient(appointment.patientId);
      showBookingCreated(appointment.startsAt, appointment.bookingKind);
      renderAll();
      showBookingResult();
      clearReturnContact();
    },
    // 逾時、5xx、429 結果不明：伺服器可能已建立預約，不能說「未送出」。
    failureMessage: (error) => {
      if (error.message === CONTENT_CHANGED)
        return unsureSends.size > 0
          ? `前一次送出的結果還不確定。請把內容改回原本的再按「送出預約」，或來電 ${CLINIC.phoneDisplay} 確認。`
          : '未送出預約：內容改過了，請按「送出預約」。';
      if (error.retryable && earlierOpen && error.reason !== 'OFFLINE')
        return `${EARLIER_SEND}這次有沒有送到也還不確定。`;
      return error.retryable &&
        !earlierOpen &&
        (unsureSends.size > 0 || error.reason !== 'OFFLINE')
        ? `無法確認預約是否已建立。請現在按「重試」（不會重複預約）${
            snapshot.bookingKind === 'follow_up'
              ? '，或先用「查詢／取消回診」確認。'
              : `；若已離開此頁，請來電 ${CLINIC.phoneDisplay} 確認。`
          }`
        : notSent('未送出預約', userErrorMessage(error));
    }
  });
});

// Export is needed only after a successful booking. A missing optional module
// must not turn a committed booking into an apparent failure.
async function setCalendarExports(appointment, context) {
  if (!currentPatientContext(context)) return;
  completedAppointment = appointment;
  const google = elements['add-to-google-calendar'];
  google.hidden = true;
  elements['calendar-app-missing'].hidden = true;
  elements['booking-complete-reminder'].hidden = true;
  google.removeAttribute('href');
  if (appointment === undefined) return;
  try {
    const { googleCalendarTarget } =
      await import('./modules/calendar-export.js');
    // 模組可能在成功畫面之後才到；只要畫面上還是同一筆預約就補上按鈕。
    if (completedAppointment !== appointment) return;
    Object.assign(
      google,
      googleCalendarTarget(appointment, {
        userAgent: navigator.userAgent,
        pageUrl: location.href
      })
    );
    google.hidden = false;
  } catch {
    if (completedAppointment !== appointment) return;
    elements['booking-complete-reminder'].textContent =
      '行事曆目前無法加入，請自行記下預約時間。';
    elements['booking-complete-reminder'].hidden = false;
  }
}

// Android 沒有 Google 日曆 App 時，Chrome 會導回本頁並帶這個 hash：留在完成頁
// 顯示一行提醒，再把 hash 拿掉。頁面載入時就帶著它（重新整理）只拿掉，不顯示。
function calendarAppMissing(event) {
  if (location.hash !== '#calendar-app-missing') return;
  history.replaceState(null, '', location.pathname + location.search);
  elements['calendar-app-missing'].hidden = !event;
}
calendarAppMissing();
window.addEventListener('hashchange', calendarAppMissing);

// 回診確認帶入的電話與生日只屬於那一次回診流程；離開流程就清掉，
// 免得共用裝置上的下一個人在初診表單看見前一位的資料（F-W12-15）。
function clearReturnContact() {
  for (const id of [
    'patient-phone',
    'patient-birth-month',
    'patient-birth-day'
  ])
    elements[id].value = '';
  carriedReturnContact = false;
  clearVisitRequest();
}

// 備註與「關於這次門診」只屬於那一次預約：約成了、離開查詢到的人，或改由他接著約回診，就清掉。
function clearVisitRequest() {
  const note = /** @type {HTMLTextAreaElement} */ (elements['patient-note']);
  note.value = '';
  for (const box of elements['patient-request-tags'].querySelectorAll('input'))
    box.checked = false;
}

// 離開本頁（社群連結、政策頁）再回來時，手機可能已經把這個分頁收掉重載（U1e）。
// 只記看診項目、時段與送出時間，留在這個分頁；姓名、電話、生日與備註不存。
// 有明確結果或重新開始就清掉（不給 sentAt）；''＝還沒送過，0＝結果不明的是別的時段。
function keepProgress(sentAt) {
  try {
    window.sessionStorage.setItem(
      'bookingProgress',
      sentAt === undefined || selectedBookingType !== 'initial'
        ? ''
        : `${selectedServiceId} ${selectedSlotId} ${sentAt}`
    );
  } catch {
    // 瀏覽器不給存時照舊從第一步開始。
  }
}

async function restoreProgress() {
  const saved = readSession('bookingProgress');
  if (!saved) return;
  const { resumeProgress } = await import('./modules/patient-progress.js');
  const found = resumeProgress(
    saved,
    (all) => groupSlotsByDate(availableSlots(all)),
    EARLIER_SEND
  );
  // 載入期間使用者已經自己選了，就以他選的為準；同一個項目、前一次又結果不明，
  // 還是接回那一格並說明。
  if (
    !found ||
    ![undefined, found.unsure && found.serviceId].includes(selectedServiceId)
  )
    return;
  selectedServiceId = found.serviceId;
  selectedSlotId = found.slotId;
  activeSlotDate = found.date;
  renderAll();
  renderConfirmation();
  showStep(found.date ? 3 : 2, { focusHeading: false });
  // 接不回時段就停在第二步：說明放在看得到的地方。
  message(...found.message);
  if (found.unsure) reveal(found.message[2]);
}

function restartBooking({ focusHeading = true } = {}) {
  keepProgress();
  unsureSends.clear();
  if (apiMode) {
    client?.clearPatientContext?.();
    // 開頁時已經載入過這個模組，這裡只是再拿一次。
    import('./modules/internal-test-booking-transport.js')
      .then(({ forgetAllSends }) => forgetAllSends())
      .catch(() => {});
  }
  resetManagedContext();
  completedAppointmentId = undefined;
  setCalendarExports(undefined);
  elements['booking-lookup-form'].reset();
  elements['booking-lookup-status'].hidden = true;
  elements['booking-lookup-status'].textContent = '';
  elements['booking-result'].textContent = '';
  elements['patient-booking-form'].reset();
  touched.clear();
  verifiedReturnBooking = false;
  carriedReturnContact = false;
  selectedBookingType = 'initial';
  selectedSlotId = undefined;
  selectedServiceId = undefined;
  activeSlotDate = undefined;
  activeSlotMonth = undefined;
  syncSelectedBookingType();
  renderAll();
  showStep(1, { focusHeading });
  message('已重新開始。', 'info');
}

for (const id of ['book-another', 'booking-initial-again'])
  elements[id].addEventListener('click', () => {
    if (!bookingSubmissionPending) restartBooking();
  });

// 有已填內容時先確認；「取消」是預設焦點，誤按 Enter 不會清掉資料。
elements['booking-restart'].addEventListener('click', async () => {
  if (bookingSubmissionPending) return;
  const filled = [
    ...elements['patient-booking-form'].querySelectorAll('input, textarea')
  ].some((input) =>
    input.type === 'checkbox' || input.type === 'radio'
      ? input.checked
      : input.value.trim() !== ''
  );
  if (filled) {
    const { confirmDialog } = await import('./modules/confirm-dialog.js');
    if (
      !(await confirmDialog('清除已填的資料並重新開始？', {
        confirmLabel: '清除並重新開始'
      }))
    )
      return;
  }
  restartBooking();
});

// 回診查詢只有「電話＋月日」一種方式（BOOKING-MINIMIZATION-2026-09-22）。
function lookupVerification() {
  return {
    phone: elements['booking-lookup-phone'].value,
    birthDate: monthDayValue(
      'booking-lookup-birth-month',
      'booking-lookup-birth-day'
    )
  };
}

// 動態匯入沒有逾時：選用的模組最多等 3 秒，卡住時不擋結果畫面。
const atMost3s = (pending) =>
  Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 3000))]);

// 卡片內容在查詢或建立預約之後才用到，延後載入。
let bookingCards;
async function loadBookingCards() {
  bookingCards ??= await import('./modules/patient-booking-cards.js');
}

function renderManagedAppointments() {
  const box = elements['booking-lookup-results'];
  if (returnInvite === undefined && managedAppointments.length === 0) {
    box.replaceChildren();
    return;
  }
  if (bookingCards === undefined) {
    // 只補畫同一次查詢、仍開著的對話框：期間換了查詢，或對話框沒開（含剛建立
    // 預約時），畫面與訊息都不動；後一次查詢與重新打開時會各自再畫。
    const context = capturePatientContext();
    const onScreen = () =>
      elements['booking-management-dialog'].open &&
      currentPatientContext(context);
    loadBookingCards().then(
      () => onScreen() && renderManagedAppointments(),
      () =>
        onScreen() &&
        message(
          `無法顯示預約內容，請重新整理或來電 ${CLINIC.phoneDisplay}。`,
          'error',
          'booking-lookup-status'
        )
    );
    return;
  }
  // 有回診邀請時一定沒有預約卡：每次查詢都先清空兩者。
  box.innerHTML = assertRenderable(
    returnInvite !== undefined
      ? bookingCards.returnInviteHtml(returnInvite.result)
      : managedAppointments
          .map((appointment) =>
            bookingCards.managedCardHtml(appointment, {
              code: codeLabel(appointment.id),
              state: dataReady ? state : undefined,
              canManage: !apiMode || Boolean(currentReturnSession()),
              busy: managedOperationPending(appointment.id),
              nowMs: Date.now()
            })
          )
          .join('')
  );
  if (box.querySelector('[data-contact-fallback]')) void fillContact();
}

// 暫時性錯誤與名額被搶顯示伺服器的中文訊息；「請來電」只留給其餘被拒的情況。
const managedFailure = (verb) => (error) =>
  error.message.includes('已取消')
    ? '這筆預約已取消。'
    : error.retryable ||
        // shortcut: 無 reason 時（本機 staging transport）退回比對訊息「另選時段／改選對應」；
        // 其餘 CONFLICT（例如截止後）請來電。staging 也帶 reason 後移除訊息比對。
        isSlotLost(error, error.message) ||
        error.message.includes('3 個月')
      ? userErrorMessage(error)
      : `此預約無法線上${verb}，請來電 ${CLINIC.phoneDisplay}。`;

async function confirmManagedAction(context, control, text, options) {
  if (managedConfirmationPending) return false;
  managedConfirmationPending = true;
  const stillCurrent = () =>
    control.isConnected &&
    elements['booking-management-dialog'].open &&
    currentPatientContext(context);
  try {
    const { confirmDialog } = await import('./modules/confirm-dialog.js');
    if (!stillCurrent()) return false;
    const asked = confirmDialog(text, options);
    // WebKit 在另一個 modal 內第二次開啟時，焦點會留在對話框本身；明確放到「取消」。
    const cancel = document.querySelector('.confirm-dialog .button-secondary');
    cancel?.focus();
    setTimeout(() => cancel?.focus(), 0);
    return (await asked) && stillCurrent();
  } catch {
    if (!stillCurrent()) return false;
    message(
      '無法開啟確認畫面，請稍後重試或來電診所。',
      'error',
      'booking-lookup-status'
    );
    return false;
  } finally {
    managedConfirmationPending = false;
  }
}

function openBookingManagement(trigger, title = '查詢／取消回診') {
  if (bookingSubmissionPending) return;
  elements['booking-management-heading'].textContent = title;
  elements['booking-management-close'].setAttribute(
    'aria-label',
    `關閉${title}`
  );
  renderManagedAppointments();
  bookingManagementReturnFocus = trigger;
  elements['booking-management-dialog'].showModal();
  elements['booking-management-heading'].setAttribute('tabindex', '-1');
  elements['booking-management-heading'].focus();
}

for (const id of ['booking-management-open', 'booking-result-manage'])
  elements[id].addEventListener('click', (event) =>
    openBookingManagement(event.currentTarget)
  );

elements['booking-management-close'].addEventListener('click', () => {
  elements['booking-management-dialog'].close();
});

elements['booking-management-dialog'].addEventListener('close', () => {
  elements['booking-lookup-form'].reset();
  // 錯誤屬於剛才那次查詢，表單清空了就不留；查到的結果還在，訊息也留著。
  const status = /** @type {HTMLElement} */ (elements['booking-lookup-status']);
  if (status.dataset.state === 'error') {
    status.hidden = true;
    status.textContent = '';
  }
  bookingManagementReturnFocus?.focus({ preventScroll: true });
  bookingManagementReturnFocus = undefined;
});

elements['booking-lookup-form'].addEventListener('submit', async (event) => {
  event.preventDefault();
  if (bookingSubmissionPending) return;
  const verification = lookupVerification();
  // 送出當下就記住：查詢途中關掉視窗會清空查詢表單，成功時不能再從欄位讀。
  const typedContact = [
    'booking-lookup-phone',
    'booking-lookup-birth-month',
    'booking-lookup-birth-day'
  ].map((id) => elements[id].value);
  // 新一次身份查詢不得留下前一次的卡片與授權，即使表單在本地驗證失敗。
  resetManagedContext();
  // 只清回診確認帶入的值；使用者自己打的電話與生日（初診、本機回診）要保留。
  if (carriedReturnContact) {
    clearReturnContact();
    updateSubmitState();
  }
  const context = capturePatientContext();
  if (apiMode) {
    client?.clearPatientContext?.();
    verifiedReturnBooking = false;
    if (selectedBookingType === 'follow_up') {
      selectedBookingType = 'initial';
      selectedSlotId = undefined;
      if (bookingResultPanel.hidden)
        showStep(1, { focusHeading: false, scroll: false });
    }
    if (state !== undefined) renderAll();
  }
  // 漏填是本地可判斷的，指出哪一欄不洩漏任何身分資訊；只有伺服器回「不符」才用通用訊息。
  const missing = [
    ['booking-lookup-phone', '請填寫聯絡電話。'],
    ['booking-lookup-birth-month', '請填寫出生的月份。'],
    ['booking-lookup-birth-day', '請填寫出生的日期。']
  ];
  for (const [id] of missing) elements[id].removeAttribute('aria-invalid');
  const blank = missing.find(([id]) => elements[id].value.trim() === '');
  if (blank !== undefined) {
    elements[blank[0]].setAttribute('aria-invalid', 'true');
    // 電話欄本來就連著格式提示，兩個都要讀。
    elements[blank[0]].setAttribute(
      'aria-describedby',
      blank[0] === 'booking-lookup-phone'
        ? 'booking-lookup-status booking-lookup-phone-hint'
        : 'booking-lookup-status'
    );
    message(blank[1], 'error', 'booking-lookup-status');
    elements[blank[0]].focus();
    return;
  }
  const control = elements['booking-lookup-form'].querySelector(
    'button[type="submit"]'
  );
  await runUiAction({
    control,
    pendingLabel: '查詢中…',
    pendingMessage: '正在查詢回診。',
    anchorId: 'booking-lookup-status',
    context,
    action: async () => {
      // 與查詢同時下載卡片，通常結果一到就能畫出並移入焦點。3 秒沒到就先顯示
      // 結果訊息；補畫與載不到由繪製那邊處理。
      const cards = atMost3s(loadBookingCards().catch(() => {}));
      const result = await client.request('/patient/bookings/lookup', {
        method: 'POST',
        body: JSON.stringify(verification)
      });
      if (apiMode) {
        if (result?.sessionId !== currentReturnSession() || !result?.sessionId)
          throw new Error(PATIENT_LOOKUP_ERROR);
        if (
          result.outcome === 'existing' &&
          typeof result.appointmentId === 'string'
        ) {
          try {
            const detail = await client.request(
              `/bookings/${result.appointmentId}`
            );
            if (
              !isContractBooking(detail) ||
              detail.appointmentId !== result.appointmentId ||
              typeof detail.status !== 'string' ||
              typeof detail.startsAt !== 'string'
            )
              throw new Error(PATIENT_LOOKUP_ERROR);
            await cards;
            return { ...detail, maskedName: result.maskedName };
          } catch (error) {
            if (
              currentPatientContext(context) &&
              currentReturnSession() === result.sessionId
            )
              client.clearPatientContext?.();
            throw error;
          }
        }
        if (
          result.outcome !== 'schedule' ||
          result.appointmentId !== undefined
        ) {
          if (currentPatientContext(context)) client.clearPatientContext?.();
          throw new Error(PATIENT_LOOKUP_ERROR);
        }
      }
      await cards;
      return result;
    },
    onSuccess: async (result) => {
      if (result?.outcome === 'schedule') {
        returnInvite = { typedContact, result };
        renderManagedAppointments();
        message('找到您的回診資料。', 'success', 'booking-lookup-status');
        return;
      }
      if (isContractBooking(result)) {
        lastLookupVerification = {};
        rememberManagedAppointment(managedFromContract(result));
        message('找到 1 筆預約。', 'success', 'booking-lookup-status');
        return;
      }
      lastLookupVerification = verification;
      managedAppointments = result.appointments;
      renderManagedAppointments();
      message(
        `找到 ${managedAppointments.length} 筆預約。`,
        'success',
        'booking-lookup-status'
      );
    },
    // 逾時、429、5xx 是服務問題，不是「查無預約」。
    failureMessage: (error) =>
      error.retryable ? userErrorMessage(error) : PATIENT_LOOKUP_ERROR
  });
});

// 看過「查到的是誰、建議何時回診」並按下按鈕，才進回診流程；在那之前不改掛號別。
elements['booking-lookup-results'].addEventListener('click', async (event) => {
  const button = event.target.closest('[data-return-book]');
  if (button === null || bookingSubmissionPending || returnInvite === undefined)
    return;
  if (!currentReturnSession()) {
    recoverExpiredReturnSession('booking-lookup-status');
    return;
  }
  const { typedContact } = returnInvite;
  // 改走回診了：先前留下的初診進度不再帶回。
  keepProgress();
  returnInvite = undefined;
  button.disabled = true;
  const context = capturePatientContext(true);
  verifiedReturnBooking = true;
  ['patient-phone', 'patient-birth-month', 'patient-birth-day'].forEach(
    (id, index) => {
      elements[id].value = typedContact[index];
    }
  );
  carriedReturnContact = true;
  clearVisitRequest();
  selectedBookingType = 'follow_up';
  selectedSlotId = undefined;
  activeSlotDate = undefined;
  activeSlotMonth = undefined;
  if (selectedServiceId === undefined && PATIENT_SERVICES.length === 1) {
    selectedServiceId = PATIENT_SERVICES[0].id;
  }
  const loaded = state !== undefined || (await requestPatientState());
  if (!currentPatientContext(context) || !verifiedReturnBooking) return;
  bookingManagementReturnFocus = undefined;
  elements['booking-management-dialog'].close();
  if (!loaded) {
    showStep(1);
    return;
  }
  renderAll();
  showStep(selectedServiceId === undefined ? 1 : 2);
  message('已確認回診身分，請選擇時段。不必再填寫姓名或電話。', 'success');
});

elements['booking-lookup-results'].addEventListener('click', async (event) => {
  const button = event.target.closest('[data-managed-cancel]');
  if (button === null || (apiMode && !currentReturnSession())) return;
  const appointment = managedAppointments.find(
    (item) => item.id === button.dataset.managedCancel
  );
  if (appointment === undefined || managedOperationPending(appointment.id))
    return;
  const context = capturePatientContext(apiMode);
  const body = JSON.stringify(lastLookupVerification ?? {});
  if (
    !(await confirmManagedAction(
      context,
      button,
      `確定取消 ${original(appointment)}？取消後時段會立即釋出。`,
      {
        title: '取消這筆預約？',
        confirmLabel: '確認取消',
        cancelLabel: '保留預約',
        danger: true
      }
    ))
  )
    return;
  await runUiAction({
    control: button,
    pendingLabel: '取消中…',
    pendingMessage: '正在取消預約。',
    anchorId: 'booking-lookup-status',
    context,
    managedId: appointment.id,
    action: () =>
      client.request(`/patient/bookings/${appointment.id}/self-cancel`, {
        method: 'POST',
        body
      }),
    onSuccess: async (result) => {
      if (isContractBooking(result)) {
        rememberManagedAppointment({
          ...appointment,
          status: result.status
        });
        await refreshPublishedGrid(context);
        if (!currentPatientContext(context)) return;
      } else {
        state = result.state;
        managedAppointments = managedAppointments.map((item) =>
          item.id === result.appointment.id ? result.appointment : item
        );
        renderManagedAppointments();
      }
      if (appointment.id === completedAppointmentId) {
        setComplete('預約已取消', '取消已完成，原時段已釋出。', true);
        elements['booking-complete-phone'].hidden = true;
        setCalendarExports(undefined, context);
        elements['booking-result'].innerHTML = assertRenderable(
          `<strong>${whenHtml(appointment.startsAt)}</strong><span>已取消</span>`
        );
      }
      renderSlots();
      message('預約已取消，原時段已釋出。', 'success', 'booking-lookup-status');
    },
    failureMessage: managedFailure('取消')
  });
});

elements['booking-lookup-results'].addEventListener('click', async (event) => {
  const button = event.target.closest('[data-managed-reschedule]');
  if (button === null || (apiMode && !currentReturnSession())) return;
  const appointment = managedAppointments.find(
    (item) => item.id === button.dataset.managedReschedule
  );
  if (appointment === undefined || managedOperationPending(appointment.id))
    return;
  const card = button.closest('.booking-lookup-card');
  const select = card?.querySelector('[data-managed-reschedule-slot]');
  const targetSlotId = select?.value;
  if (!targetSlotId) {
    message('請選擇新時段。', 'error', 'booking-lookup-status');
    return;
  }
  const targetOption = [...(select?.options ?? [])].find(
    (option) => option.value === targetSlotId
  );
  const context = capturePatientContext(apiMode);
  const body = JSON.stringify({
    ...(lastLookupVerification ?? {}),
    targetSlotId
  });
  if (
    !(await confirmManagedAction(
      context,
      button,
      `確定把 ${original(appointment)}改到 ${shortWhen(targetOption.dataset.at)}？原時段會立即釋出。`,
      {
        title: '改期這筆預約？',
        confirmLabel: '確認改期',
        cancelLabel: '不改期'
      }
    ))
  )
    return;
  await runUiAction({
    control: button,
    pendingLabel: '改期中…',
    pendingMessage: '正在改期。',
    anchorId: 'booking-lookup-status',
    context,
    managedId: appointment.id,
    action: () =>
      client.request(`/patient/bookings/${appointment.id}/self-reschedule`, {
        method: 'POST',
        body
      }),
    onSuccess: async (result) => {
      if (isContractBooking(result) && result.startsAt !== undefined) {
        rememberManagedAppointment({
          ...appointment,
          startsAt: result.startsAt,
          status: result.status ?? 'confirmed',
          slotId: targetSlotId
        });
        await refreshPublishedGrid(context);
        if (!currentPatientContext(context)) return;
      } else {
        state = result.state;
        managedAppointments = managedAppointments.map((item) =>
          item.id === result.appointment.id ? result.appointment : item
        );
        renderManagedAppointments();
      }
      if (appointment.id === completedAppointmentId) {
        // 結果畫面的 Google 日曆網址讀
        // completedAppointment；它不跟著新時間更新，改期後加入行事曆的仍是舊時間。
        const startsAt = isContractBooking(result)
          ? result.startsAt
          : result.appointment.startsAt;
        completedAppointment = { ...completedAppointment, startsAt };
        await atMost3s(setCalendarExports(completedAppointment, context));
        if (!currentPatientContext(context)) return;
        setComplete('預約已改期', '改期已完成，請以新時段為準。');
        // 地址與健保卡提醒改期後一樣要看，留著。
        const box = elements['booking-result'];
        const kept = box.querySelectorAll('dl, p');
        box.innerHTML = assertRenderable(
          `<strong>${whenHtml(startsAt)}</strong><span>已改期</span>`
        );
        box.append(...kept);
      }
      renderSlots();
      message('預約已改期，原時段已釋出。', 'success', 'booking-lookup-status');
    },
    failureMessage: managedFailure('改期')
  });
});

document.querySelector('.skip-link').addEventListener('click', (event) => {
  event.preventDefault();
  window.location.hash = 'patient-main';
  elements['patient-main'].focus({ preventScroll: true });
});

// 鍵名從 state-schema 匯入，不再抄一份字串：SCHEMA_VERSION 一改，抄本就會對不
// 上，而症狀是「另一個分頁改了資料這裡卻不更新」——沒有錯誤、沒有紅字，只是靜
// 靜地不同步（v4→v5 當下就發生了）。
window.addEventListener('storage', async (event) => {
  if (event.key !== storageKey) return;
  const refreshed = await requestPatientState();
  if (refreshed === undefined) return;
  if (refreshed.maintenanceActive)
    message('預約系統已進入維護，請稍後再試。', 'info');
});

function applyLocalStorageNotices() {
  elements['patient-preview-warning'].textContent =
    LOCAL_STORAGE_NOTICE.warning;
  elements['synthetic-confirmation-text'].textContent =
    LOCAL_STORAGE_NOTICE.confirmation;
}

const environmentBadge = document.querySelector('.environment-badge');
if (apiMode) {
  environmentBadge.lastChild.textContent = 'INTERNAL TEST';
  elements['patient-env-boundary'].textContent = '內部測試頁面 · 非正式上線';
  elements['patient-preview-warning'].textContent = API_STORAGE_NOTICE.warning;
  elements['synthetic-confirmation-text'].textContent =
    API_STORAGE_NOTICE.confirmation;
} else if (isOnline) {
  environmentBadge.lastChild.textContent = 'ONLINE PREVIEW';
  elements['patient-env-boundary'].textContent =
    '公開網址持有人可存取 · 資料只保存在本機瀏覽器';
  applyLocalStorageNotices();
} else {
  // 靜態預設是中性文字（P9）：「只保存在本機」只在確定是本機模式時才說。
  elements['patient-env-boundary'].textContent = '資料只保存在本機瀏覽器';
  applyLocalStorageNotices();
}

// 換步驟時自己量、自己捲。Safari 27 起的捲動錨定（內容高度一變就跟著挪捲動位置）會在
// 平滑捲動途中再挪一次：換到第二步時捲過頭好幾百 px，整張卡片跑到畫面外。
document.documentElement.style.setProperty('overflow-anchor', 'none');

// 頁首在窄寬會折成兩列（320 寬 108px）：捲動對齊與黏頂狀態列用實際高度，焦點才不被蓋住。
// 寫成行內樣式：用固定高度的那兩條在 clinic-booking.css（官網凍結檔），不能改。
// 頁首佔了畫面四分之一以上（字放大）就不黏、跟著內容捲走（styles.css），這時捲動
// 對齊與狀態列也不必讓出它的高度。換步驟的捲動看 position，不黏時當作 0。
const fitHeader = () => {
  const height = header.offsetHeight;
  const scrolls = height > window.innerHeight / 4;
  document.body.toggleAttribute('data-header-scrolls', scrolls);
  const room = scrolls ? 0 : height;
  document.documentElement.style.scrollPaddingTop = `calc(${room}px + var(--space-xs))`;
  elements['patient-status'].style.top = `calc(${room}px + var(--space-2xs))`;
};
new ResizeObserver(fitHeader).observe(header);
window.addEventListener('resize', fitHeader);

// 載入前先留版面，避免資料到達時跳動（CLS）：線上模式先顯示流程與預設公告
//（標題與內文和資料到達後同高）。
if (apiMode) {
  elements['patient-booking-app'].hidden = false;
  elements['patient-announcement'].innerHTML = assertRenderable(
    `<div><strong>線上預約測試中：</strong><span>${API_STORAGE_NOTICE.announcement}</span></div>`
  );
}
// 診所公告：讀不到就不顯示，不等它也不擋預約；晚一點才載入模組，不佔首屏。
if (apiMode)
  import('./modules/clinic-announcement.js')
    .then(({ showClinicAnnouncement }) =>
      showClinicAnnouncement(elements['patient-clinic-announcement'])
    )
    .catch(() => {});
renderServices();
renderBookingTypeButtons();
// 標籤是常數，只畫一次：重畫會清掉使用者已經勾好的選擇。
renderPatientTags();

// 初始載入不搶焦點；失敗時也要讓狀態與重試按鈕留在可見的第一步。
showStep(1, { focusHeading: false, scroll: false });
// 重新整理前有一次結果不明：不管時段讀不讀得到，之後的說明都要帶著。
if (readSession('bookingProgress')?.split(' ')[2])
  unsureSends.set('', -Infinity);
try {
  client = await resolveApiClient();
  const loadedState = await requestPatientState();
  elements['booking-management-open'].disabled = false;
  if (
    loadedState !== undefined &&
    !loadedState.maintenanceActive &&
    loadedState.returnSessionExpired !== true
  ) {
    message('已載入診所發布的門診時段。', 'success');
    await restoreProgress().catch(() => {});
    // 測試閱讀確認需覆寫載入成功訊息。
  }
} catch (error) {
  stateReadPending = false;
  stopServiceWait();
  renderServices();
  elements['booking-fallback'].hidden = true;
  elements['patient-booking-app'].hidden = false;
  message(loadFailure(error), 'error', undefined, () =>
    requestPatientState({ retry: true })
  );
}
// 接回進度之後才接上：重新整理時瀏覽紀錄還停在原本那一步，剛好對得上。
import('./modules/patient-history.js')
  .then(({ followSteps }) => {
    followHistory = followSteps({
      allow: (step) =>
        !bookingSubmissionPending &&
        [true, selectedServiceId, selectedSlotId][step - 1] !== undefined,
      show: showStep
    });
  })
  .catch(() => {});
