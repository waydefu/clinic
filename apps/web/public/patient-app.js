// 小檔排在最前面，發布時併回這個檔。它們用到的第一個外部檔也是 trusted-html.js
// （web-merge.test.mjs 檢查）。
import { elements } from './modules/patient-app/shared.js';
import {
  message,
  notice,
  callButton,
  syncStatusVisibility,
  UNREAD,
  clearMessage,
  phrases,
  setText
} from './modules/patient-app/notices.js';
import {
  clearUnconfirmed,
  showFieldErrors,
  patientInput,
  formFields,
  touched,
  NATIONALITY_INPUTS,
  fieldUi,
  FIELD_INPUTS,
  monthDayValue
} from './modules/patient-app/form.js';
import { lookupPhone } from './modules/patient-app/lookup-phone.js';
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
import { isUpcomingSlot } from './modules/schedule-engine.js';
import {
  DEFAULT_ANNOUNCEMENT_BODY,
  storageKey
} from './modules/state-schema.js';
import {
  escapeHtml,
  formatFullDate,
  formatTime,
  groupSlotsByDate,
  spriteIcon
} from './modules/ui-format.js';
import { apiClient } from './modules/api-client.js';
import { isSlotLost, isSlotTaken } from './modules/api-client.js';
import {
  httpTransportError,
  isInternalTestBookingEnabled,
  isUnknownBookingAddress,
  PATIENT_LOOKUP_ERROR,
  resolveApiClient,
  submitFailureText,
  userErrorMessage
} from './modules/api-client.js';
import { runPendingAction } from './modules/async-action.js';
import {
  browserKeepsPlace,
  glideTo,
  gliding,
  holdHeight,
  moveBy,
  scrollToElement,
  showNow
} from './modules/scroll-motion.js';

const identityKeyStorage = 'beauessence_patient_last_identity';
const isOnline = !['127.0.0.1', 'localhost'].includes(window.location.hostname);
// 資料去向的告知（AUD-15）。patient.html 內的預設文字是「本機模式」：資料只在
// 這台瀏覽器（沒有 JavaScript 時也正確）。API 模式（內部測試路由）會把資料送到
// 診所的測試伺服器，同樣那幾句就必須換掉，不能照樣說「只存瀏覽器」。
const apiMode = isInternalTestBookingEnabled();
// 不是診所提供的網址：不載入流程，也不能送出，只說該去哪裡約。
const wrongAddress = isUnknownBookingAddress();
const API_STORAGE_NOTICE = {
  // 長度與 patient.html 的預設句相近：換字時橫幅行數不變，頁面不位移（CLS）。
  warning:
    '合成測試預覽｜勿填真實患者或健康資料；請只用虛構的姓名、電話與出生月日。',
  confirmation: '我了解此頁為測試版本，填寫的資料會送到診所的測試伺服器。',
  confirmationError: '請勾選此項才能送出：確認資料會送到診所的測試伺服器。',
  // <wbr>：放不下時整組換行，「測試伺服器」不拆成兩行。
  announcement:
    '目前為<wbr>測試版本，<wbr>輸入的資料<wbr>會送到<wbr>診所的<wbr>測試伺服器。'
};
// 本機／線上預覽模式（資料只在這台瀏覽器）才明確設定的兩句；靜態預設是中性文字。
const LOCAL_STORAGE_NOTICE = {
  warning: '合成測試預覽｜勿填真實患者或健康資料；測試資料只存本機瀏覽器。',
  confirmation: '我了解此頁為測試版本，填寫的資料只會保存在我這台裝置的瀏覽器。'
};
// 後備文案只給「JS 沒跑」。JS 在跑時失敗不再打開它（它會叫人檢查 JavaScript）；
// 線上模式載入中直接顯示（停用的）流程與載入說明，不留空白。
elements['booking-fallback'].hidden = !wrongAddress;
if (wrongAddress) {
  // 拿掉標記，樣式才會讓這一塊出現；示範說明與查詢按鈕在這裡都不適用。
  document.documentElement.removeAttribute('data-js');
  document.querySelector('.patient-notice').toggleAttribute('hidden', true);
  elements['booking-management-open'].toggleAttribute('hidden', true);
  elements['booking-fallback'].innerHTML = assertRenderable(
    `<p id="noscript-heading" role="heading" aria-level="1"><strong>這個網址不能預約，請改用診所提供的<span class="whole">網址，</span>或來電 <span class="phone"><a href="${CLINIC.phoneHref}">${CLINIC.phoneDisplay}</a>。</span></strong></p>`
  );
}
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
let client = apiMode || wrongAddress ? undefined : apiClient;
let state;
let selectedBookingType = 'initial';
let selectedServiceId;
let selectedSlotId;
let clearedSlotId;
let completedAppointmentId;
let completedAppointment;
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
// 重新整理以前送出、還不知道結果的那一格。
let restoredSlotId;
const EARLIER_SEND = `前一次送出的結果還不確定，可能已經建立，請來電 ${CLINIC.phoneDisplay} 確認。`;
const notSent = (label, text) =>
  unsureSends.size === 0
    ? `${label}：${text}`
    : `${EARLIER_SEND}這次沒有送出：${text}`;
// 沒有網路、被限速擋在門口（429），或診所暫停線上預約：這一次確定沒有建立預約（B2）。
const notReached = (error) =>
  error.reason === 'OFFLINE' ||
  error.code === 'RATE_LIMITED' ||
  error.paused === true;
// 次數用完時伺服器寫得出要等幾分鐘；急的人也要知道可以打電話。
const failureWords = (error) =>
  userErrorMessage(error).replace(
    /( \d+ 分鐘後再試)。$/,
    `$1，或來電 ${CLINIC.phoneDisplay}。`
  );
// 同一份內容得到明確的答覆，那一筆就有結果了。五分鐘內、同一次回診確認底下重送才是
// 同一個請求（internal-test-booking-transport 的 stickyKey）；超過、重新確認過身分或
// 內容不同，前一筆仍然不明。
const sameSend = (startedAt, before) => startedAt - before < 290_000;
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
    // 一直還沒讀到整份：只有時段的那一份別處不能用，等「重試」讀整份。
    state !== undefined &&
    currentPatientContext(context) &&
    readGeneration === stateReadGeneration &&
    generation === gridRefreshGeneration &&
    // 沒讀到、客人又已經選好另一格：留著現在這份，不把他選的收走。
    !(slotsUnread && chosenSlot())
  )
    state = { ...state, slots, slotsUnread };
}

// 這一格剛約成或剛被約走：不等重讀，先從清單拿掉。
function dropSlot(slotId) {
  if (state === undefined) return;
  state = { ...state, slots: state.slots.filter(({ id }) => id !== slotId) };
}

// 伺服器已經答了就先告訴客人，時段表在背後重讀；卡住或失敗都不改已經說的話。
async function refreshGridLater(context) {
  await refreshPublishedGrid(context).catch(() => {});
  // 手指還按著時先不重畫，不然放開時已經不在按鈕上，那一下就不算數。
  while (pressing) await new Promise((resolve) => setTimeout(resolve, 50));
  // 讀的途中換了一位（幫其他人預約）：那一份不算，替現在這一位重讀。
  if (!currentPatientContext(context))
    return refreshGridLater(capturePatientContext());
  redrawInPlace(calendar, renderSlots);
  if (document.body.dataset.bookingFlowStep === '3') renderConfirmation();
  // 查詢視窗正在挑新時段的那一份也換新；沒讀到就留著原本的。
  if (!state?.slotsUnread) renderCards?.refreshPicker();
}

// 月曆整份重畫，焦點還給同一顆。
function redrawInPlace(view, draw) {
  const box = view.list.parentElement;
  const focused = document.activeElement;
  const same =
    box.contains(focused) &&
    ['slot-month', 'slot-date', view.attr]
      .map((key) => `[data-${key}="${focused.getAttribute(`data-${key}`)}"]`)
      .join();
  draw();
  if (same) box.querySelector(same)?.focus({ preventScroll: true });
}

function noticeWithRetry(title, text, anchorId) {
  message(`${title.replaceAll('<wbr>', '')}。${text}`, 'error', anchorId);
  notice(elements[anchorId ?? 'patient-status'], title, text, () =>
    requestPatientState({ retry: true })
  );
}

// 結果出現後把焦點與畫面帶到訊息：重畫卡片會讓按鈕消失，焦點不能掉到 body。
function reveal(anchorId, control) {
  scrollToElement(elements[anchorId], 'center', header);
  // 焦點不放在 live region（同一則訊息會被唸兩次）：查詢對話框移到結果卡，
  // 其餘回到剛按的控制項。finally 會重畫卡片，所以等它做完再移。
  queueMicrotask(() => {
    if (
      anchorId !== 'booking-lookup-status' ||
      !focusCard(elements['booking-lookup-results'])
    )
      control?.focus({ preventScroll: true });
  });
}

function focusCard(results) {
  const card = results.querySelector('.booking-lookup-card');
  if (card === null) return false;
  card.setAttribute('tabindex', '-1');
  card.focus({ preventScroll: true });
  return true;
}

async function runUiAction({
  control,
  pendingLabel,
  pendingMessage,
  anchorId,
  action,
  onSuccess,
  // 說完結果之後才做的事；做完才解鎖同一筆。
  afterSuccess = undefined,
  failureMessage = failureWords,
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
  let done = false;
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
      done = true;
      await afterSuccess?.();
      return true;
    }
    const retry =
      outcome.retry === undefined
        ? undefined
        : () => {
            // 視窗已經關掉：打開它，進度和結果都在裡面。
            if (
              anchorId === 'booking-lookup-status' &&
              !document.querySelector('#booking-management-dialog[open]')
            )
              openBookingManagement(elements['booking-management-open']);
            return runUiAction({
              control,
              pendingLabel,
              pendingMessage,
              anchorId,
              action,
              onSuccess,
              afterSuccess,
              failureMessage,
              lockBooking,
              context,
              managedId
            });
          };
    const failure = failureMessage(outcome.error);
    const onSubmit = anchorId === 'patient-submit-status';
    // shortcut: 無 reason 時（本機 staging transport）退回以訊息「另選時段／改選對應」認出時段被搶。
    const slotLost = onSubmit && isSlotLost(outcome.error);
    // 名額被搶：拿掉那一格並清掉選取，否則已被占的時段仍可再選。其他衝突保留選取。
    // 時段表先說完再重讀。
    if (outcome.error.code === 'CONFLICT') {
      if (slotLost) {
        dropSlot(selectedSlotId);
        selectedSlotId = undefined;
        renderSlots();
        if (document.body.dataset.bookingFlowStep === '3') renderConfirmation();
      }
      void refreshGridLater(context);
    }
    // 不是時段被搶的送出衝突：病患不一定能自己排除，給來電的路。
    let text = onSubmit
      ? submitFailureText(outcome.error, slotLost, failure)
      : failure;
    const callUs = text !== failure;
    // 號碼在下面的按鈕上，句子裡不再寫一次。
    if (callUs && unsureSends.size > 0)
      text = `${EARLIER_SEND.replace(` ${CLINIC.phoneDisplay} `, '')}這次無法在網路上完成預約。`;
    // 送出時時段被搶：回到步驟二（時段表已刷新），訊息放在那裡。
    if (slotLost) showStep(2);
    const anchor = slotLost ? 'patient-read-status' : anchorId;
    message(text, 'error', anchor, retry);
    // 改期或取消還不知道結果：關掉視窗也留著，重開還看得到。
    elements[anchor]?.toggleAttribute(
      'data-unsure',
      Boolean(managedId && retry) &&
        !notReached(/** @type {any} */ (outcome).error)
    );
    if (callUs)
      elements[anchor].insertAdjacentHTML(
        'beforeend',
        assertRenderable(callButton('primary'))
      );
    // 結果不明時只留「重試」一顆：送的是同一份，不會變成兩筆（樣式與改內容後的恢復在
    // patient-brand.css、patient-history.js）。焦點也放在它上面。
    const only =
      retry &&
      onSubmit &&
      unsureSends.size > 0 &&
      elements[anchor].lastElementChild;
    if (only) only.toggleAttribute('data-only');
    if (anchor !== undefined) reveal(anchor, only || control);
    return false;
  } finally {
    unlock?.();
    unlockManaged?.(!done);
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

const RETURN_EXPIRED = '過太久了，請重新查詢。';
function recoverExpiredReturnSession(anchorId) {
  const inLookup = elements['booking-management-dialog'].open;
  if (inLookup || !bookingResultPanel.hidden) {
    // 只收掉回診帶進來的；正在約初診的，自己打的資料和時段都留著。
    if (carriedReturnContact || selectedBookingType === 'follow_up') {
      verifiedReturnBooking = false;
      selectedBookingType = 'initial';
      selectedSlotId = undefined;
      clearReturnContact();
      if (bookingResultPanel.hidden)
        showStep(1, { focusHeading: false, scroll: false });
    }
    resetManagedContext();
    if (state !== undefined) renderAll();
    message(
      RETURN_EXPIRED,
      'error',
      inLookup ? 'booking-lookup-status' : anchorId
    );
    if (inLookup) elements['booking-lookup-phone'].focus();
  } else {
    restartBooking();
    message(RETURN_EXPIRED, 'error');
  }
}

// 手機返回鍵跟著步驟走（modules/patient-history.js，用到才載入）。
let followHistory = () => {};

function settle(panel, behavior) {
  // F-W12-13：上緣停在頁首底（手機二、三步沒有頁首時是視窗頂）下方 1.25rem。
  // 自己量、自己捲：WebKit 不一定理 scroll-padding，各瀏覽器的空隙才會一致。
  // 上緣是步驟列（手機是「第 2 步，共 3 步」），不是卡片：只對齊卡片時，步驟列會被
  // 頁首切掉一半（A3）。
  const style = getComputedStyle(header);
  const headerBottom =
    style.position === 'sticky'
      ? parseFloat(style.top) + header.getBoundingClientRect().height
      : 0;
  const want =
    headerBottom +
    1.25 * parseFloat(getComputedStyle(document.documentElement).fontSize);
  const top = () =>
    Math.min(
      ...[document.querySelector('.booking-stepper'), progress, panel]
        .filter((element) => element.offsetHeight > 0)
        .map((element) => element.getBoundingClientRect().top)
    );
  // 上一步還在平滑捲動：也要換成這一步的終點。
  if (gliding() || top() < want || top() > window.innerHeight * 0.72)
    glideTo(panel, header, () => window.scrollY + top() - want, behavior);
}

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
  progress.textContent =
    step > 1 ? `第\u00a0${step}\u00a0步，共\u00a03\u00a0步` : '';
  if (step === 3) void fillContact();
  // 讀不到之後換了步驟：說明和「重試」「打電話」跟著到這一步。
  if (readFailure !== undefined) loadFailed(readFailure);
  const panel = document.querySelector(`[data-booking-step="${step}"]`);
  if (scroll && panel !== null) settle(panel, behavior);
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

// F-W12-22：每段時間自己一塊，放得下就不拆開；分隔的「、」和星期後面才換行。
function hoursLine(line) {
  const row = document.createElement('span');
  const cut = line.lastIndexOf(' ') + 1;
  row.append(line.slice(0, cut));
  line
    .slice(cut)
    .split('、')
    .forEach((range, index) => {
      if (index > 0) row.append('、');
      row.append(
        Object.assign(document.createElement('span'), {
          className: 'hours-range',
          textContent: range
        })
      );
    });
  return row;
}

function renderHours() {
  const lines = clinicHoursSummary().split('\n');
  // 標題下方的資訊卡和頁尾用同一份已發布的時間（P31）；HTML 裡的字只是還沒載入時的後備。
  const card = document.querySelector('.booking-facts li');
  card.querySelectorAll('span').forEach((line) => line.remove());
  card.append(...lines.map(hoursLine));
  elements['patient-hours-footer']?.replaceChildren(
    ...lines.flatMap((line, index) =>
      index > 0 ? ['\n', hoursLine(line)] : [hoursLine(line)]
    )
  );
}

function renderWorkspace() {
  const a = state.workspace.announcement;
  elements['patient-announcement'].hidden = a.status !== 'published';
  elements['patient-announcement'].innerHTML = assertRenderable(
    a.status === 'published'
      ? `<div><strong>${escapeHtml(a.title).replace('預約測試', '預約<wbr>測試')}：</strong><span>${apiMode && a.body === DEFAULT_ANNOUNCEMENT_BODY ? API_STORAGE_NOTICE.announcement : escapeHtml(a.body)}</span></div>`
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
      ? `預計恢復：${m.resumeAt.replace('T', ' ')}`
      : '恢復時間還沒定。';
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
    // 回診能做什麼寫在回診卡上；這一列從載入開始就是空的，不佔位置，版面不跳。
    elements['follow-up-choice-status'].textContent = '';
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
        `<button class="service-choice${service.id === selectedServiceId ? ' is-selected' : ''}" type="button" data-service="${escapeHtml(service.id)}" aria-pressed="${service.id === selectedServiceId}"${dataReady || stateReadPending ? '' : ' disabled'}><span class="service-text"><strong>${escapeHtml(service.label)}</strong></span><span class="service-go">${dataReady ? `選時段${spriteIcon('back')}` : stateReadPending ? '<span aria-hidden="true">載入中</span>' : ''}</span>${service.id === selectedServiceId ? spriteIcon('check') : ''}</button>`
    ).join('')
  );
}

// P2：已確認需回診者停用初診；資料載入前掛號別按鈕一律禁用（看診項目只在讀取中可先選，讀取失敗就停用）。
function bookingTypeAvailability() {
  if (state === undefined) return { initial: true, follow_up: true };
  if (apiMode) return { initial: !verifiedReturnBooking, follow_up: true };
  const hasFollowUp = latestFollowUp() !== undefined || verifiedReturnBooking;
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

function dayPeriodsHtml(group, { attr }) {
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
          // 改期的月曆按了就直接確認，沒有「已選」；前一次約的那格不能打勾。
          const selected = attr === calendar.attr && slot.id === selectedSlotId;
          return `<button class="slot-chip${selected ? ' is-selected' : ''}" type="button" data-${attr}="${escapeHtml(slot.id)}" aria-pressed="${selected}">${escapeHtml(formatTime(slot.startsAt))}${selected ? spriteIcon('check') : ''}</button>`;
        })
        .join('');
      return `<section class="slot-period" aria-label="${label}時段"><h4>${label}</h4><div class="slot-chip-row">${buttons}</div></section>`;
    })
    .join('');
}

// 星期一排最前面。
const weekdayOf = (dateKey) =>
  (new Date(`${dateKey}T12:00:00Z`).getUTCDay() + 6) % 7;

// 第二步的月曆：四個區塊，以及看到哪個月、哪一天（month、date）。
const calendar = {
  months: elements['patient-slot-months'],
  dates: elements['patient-slot-dates'],
  label: elements['active-slot-date-label'],
  list: elements['patient-slots'],
  attr: 'patient-slot'
};

// 第二步與查詢視窗的改期共用；`slots` 至少要有一個。
function drawCalendar(view, slots) {
  holdHeight(view.list.parentElement, () => fillCalendar(view, slots));
}
function fillCalendar(view, slots) {
  view.list.style.minHeight = '';
  const groups = groupSlotsByDate(slots);
  const months = [...new Set(groups.map((group) => group.key.slice(0, 7)))];
  if (!months.includes(view.month)) {
    const selectedMonth = view.date?.slice(0, 7);
    view.month = months.includes(selectedMonth) ? selectedMonth : months[0];
  }
  const monthGroups = groups.filter((group) =>
    group.key.startsWith(view.month)
  );
  if (!monthGroups.some((group) => group.key === view.date))
    view.date = monthGroups[0].key;
  const active = groups.find((group) => group.key === view.date);
  view.months.innerHTML = assertRenderable(
    months
      .map((key, index) => {
        const selected = key === view.month;
        const [year, month] = key.split('-').map(Number);
        // 跨年的第一個月寫出年份，才不會以為 1 月排在 12 月前面。
        const crossed = index > 0 && !months[index - 1].startsWith(year);
        return `<button class="patient-slot-month" type="button" role="tab" data-slot-month="${key}" aria-label="${year} 年 ${month} 月" aria-selected="${selected}" tabindex="${selected ? '0' : '-1'}">${crossed ? `${year}年<wbr>${month}月` : `${month} 月`}</button>`;
      })
      .join('')
  );
  // 排成月曆：診所每週有開診的星期幾各一直欄（換月份不增減），同一週一列。
  const weekdays = [
    ...new Set([
      ...state.schedule.weeklyAvailability.map(
        (entry) => (entry.weekday + 6) % 7
      ),
      ...groups.map((group) => weekdayOf(group.key))
    ])
  ].sort();
  view.dates.innerHTML = assertRenderable(
    weekdays
      .map(
        (day) =>
          `<span aria-hidden="true">${escapeHtml(WEEKDAY_LABELS[(day + 1) % 7])}</span>`
      )
      .join('') +
      monthGroups
        .map((group) => {
          const selected = group.key === view.date;
          const left = group.slots.length;
          return `<button class="patient-slot-date" type="button" role="tab" data-slot-date="${escapeHtml(group.key)}" aria-label="${escapeHtml(group.label)}，${left} 個時段" aria-selected="${selected}" tabindex="${selected ? '0' : '-1'}"><strong>${Number(group.key.slice(8))}</strong>${selected ? spriteIcon('check') : ''}${left > 2 ? '' : `<small>剩 ${left}</small>`}</button>`;
        })
        .join('')
  );
  view.dates.style.gridTemplateColumns = `repeat(${weekdays.length}, minmax(1.75rem, 8.5rem))`;
  const weekOf = (key) =>
    Math.floor((Number(key.slice(8)) + 6 - weekdayOf(key)) / 7);
  monthGroups.forEach(({ key }, index) => {
    view.dates.children[weekdays.length + index].style.gridArea =
      `${weekOf(key) - weekOf(monthGroups[0].key) + 2} / ${weekdays.indexOf(weekdayOf(key)) + 1}`;
  });
  // 年份在月份鈕上；這裡短一點，手機上不會只剩「時段」兩個字換行。
  view.label.textContent = `${active.label.replace(/^\d+年/, '')}\u00a0· ${active.slots.length}\u00a0個時段`;
  view.list.innerHTML = assertRenderable(dayPeriodsHtml(active, view));
}

// 日期與月份分頁共用同一組點擊與左右鍵行為。
function bindCalendar(view, redraw) {
  for (const key of ['month', 'date']) {
    const attr = `data-slot-${key}`;
    const box = view[`${key}s`];
    const activate = (value) => {
      view[key] = value;
      const height = view.list.offsetHeight;
      if (key === 'month') {
        view.date = undefined;
        // 日期列回到最前面，看得到選中的那天。
        view.dates.scrollLeft = 0;
      }
      redraw();
      // 時段比較少的月份先留著原本的高度，月份按鈕才不會從手指下移開。
      if (key === 'month') view.list.style.minHeight = `${height}px`;
      // 整排重畫過，焦點還給同一顆，鍵盤使用者才不會失去位置。
      box.querySelector(`[${attr}="${value}"]`)?.focus({ preventScroll: true });
    };
    box.addEventListener('click', (event) => {
      const button = event.target.closest(`[${attr}]`);
      if (!bookingSubmissionPending && button !== null)
        activate(button.getAttribute(attr));
    });
    box.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      const tabs = [...box.querySelectorAll(`[${attr}]`)];
      const current = tabs.indexOf(document.activeElement);
      if (current === -1) return;
      event.preventDefault();
      const offset = event.key === 'ArrowRight' ? 1 : -1;
      const next = tabs[(current + offset + tabs.length) % tabs.length];
      activate(next.getAttribute(attr));
      showNow(document.activeElement);
    });
  }
}

function renderSlots() {
  const slots = availableSlots();
  if (slots.length > 0) return drawCalendar(calendar, slots);
  calendar.date = undefined;
  calendar.month = undefined;
  calendar.months.replaceChildren();
  calendar.dates.replaceChildren();
  calendar.list.style.minHeight = '';
  calendar.list.replaceChildren();
  // 標題和下面的說明只講一次；讀取失敗的說明與按鈕由 loadFailed 放。
  calendar.label.textContent = '';
  if (apiMode && !dataReady) {
    if (stateReadPending) calendar.label.textContent = '正在載入可以約的時間';
  } else if (state.slotsUnread)
    // 清單是空的，但那是沒讀到，不是沒有時段。
    notice(calendar.list, ...UNREAD, async () => {
      await requestPatientState({ retry: true });
      document
        .getElementById('slot-choice-heading')
        .focus({ preventScroll: true });
    });
  else notice(calendar.list, '目前沒有<wbr>可以約的時間，<wbr>請來電');
}

// 「初診・止鼾」
const kindText = (kind, serviceId) =>
  [
    BOOKING_KIND_LABELS[kind],
    PATIENT_SERVICES.find((service) => service.id === serviceId)?.label
  ]
    .filter(Boolean)
    .join('・');

// 選好的那一格。背景重讀後已經是別人的就不算；自己送出過、還不知道結果的那一格，
// 佔住它的可能就是自己。
const chosenSlot = () =>
  state?.slots.find(
    ({ id, reservationId }) =>
      id === selectedSlotId &&
      (reservationId === undefined ||
        bookingSubmissionPending ||
        id === restoredSlotId ||
        [...unsureSends.keys()].some((key) => key.includes(id)))
  );
function renderConfirmation() {
  const slot = chosenSlot();
  elements['booking-slot-gone'].toggleAttribute('hidden', slot !== undefined);
  // 看起來不能按，但按了會帶到「重選時段」。
  elements['confirm-patient-booking'].setAttribute(
    'aria-disabled',
    String(slot === undefined)
  );
  if (slot === undefined) {
    const id = selectedSlotId ?? clearedSlotId;
    // 重讀會先清掉選取：讀完了、那一格也真的不在了，才說被約走或過期。
    setText(
      elements['booking-slot-gone-text'],
      dataReady &&
        !state.slotsUnread &&
        !availableSlots().some((item) => item.id === id)
        ? '這個時段被約走或過期了，請重選。'
        : '請再選一次時段。'
    );
    // 上下兩份摘要一起收掉，不留著剛才的日期時間。
    elements['booking-confirmation-summary'].textContent = '';
    elements['booking-summary'].textContent = '';
    return;
  }
  // 和完成頁同一種寫法：日期一行、時間最大；項目與診所名稱各是一塊，不留落單的「・」。
  const kind = `<span class="keep-phrase">${escapeHtml(kindText(selectedBookingType, selectedServiceId))}</span>`;
  elements['booking-confirmation-summary'].innerHTML = assertRenderable(
    `<strong>${whenHtml(slot.startsAt)}</strong>${kind} <span class="keep-phrase">${escapeHtml(CLINIC.name)}</span>`
  );
  elements['booking-summary'].innerHTML = assertRenderable(
    `<strong>${escapeHtml(shortWhen(slot.startsAt)).replace(/\S+$/, '<span class="when"><span>$&</span></span>')}</strong>${kind}`
  );
  updateSubmitState();
}

// 送出鈕刻意保持可按。停用的按鈕不會說明「為什麼不能按」，使用者只能自己猜；
// 改為按下後把問題逐欄指出來，並把焦點帶到第一個要修正的地方。
function updateSubmitState() {
  // 回診沿用原聯絡資料：收起來的身分欄位不算沒填完。
  const problems =
    Object.keys(showFieldErrors()).length > 0 && !hasReturnSession();
  const notice = elements['patient-submit-status'].textContent;
  if (
    !problems &&
    // 兩種可能同時標著：都改好了才收。
    document.querySelector('#synthetic-confirmation-error[hidden]') &&
    /：(請看欄位下面|請先勾選)/.test(notice)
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
  return `<span class="when">${piece(date.slice(0, year))}<wbr>${piece(date.slice(year))} ${piece(weekday)}</span> <span class="when">${piece(formatTime(startsAt))}</span>`;
};

// 「12月3日（四）12:00」；確認句用這個，不用「 · 」。
const shortWhen = (startsAt) =>
  `${formatFullDate(startsAt)
    .replace(/^\d+年/, '')
    .replace(/ 星期(.)$/, '（$1）')} ${formatTime(startsAt)}`;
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
  elements['book-another'].textContent = cancelled ? '重新預約' : '再約一筆';
}

// 完成頁只寫日期時間（COMPLETE-PAGE-2026-12-26）；初診不能在網頁更改或取消，另寫來電說明。
function showBookingCreated(startsAt, kind) {
  const initial = kind === 'initial';
  setComplete('預約已建立');
  elements['booking-complete-phone'].hidden = !initial;
  elements['booking-result-manage'].hidden = initial;
  bookingResultPanel.removeAttribute('data-unsure');
  // 剛約好的人想改時間會誤按「再約一筆」，所以寫明是替別人約。
  elements['book-another'].textContent = '幫其他人預約';
  elements['booking-result'].innerHTML = assertRenderable(
    `<strong>${whenHtml(startsAt)}</strong>`
  );
  message(`預約已建立：${shortWhen(startsAt)}。`, 'success');
}

function renderAll() {
  // 一直還沒讀到：只畫不靠資料的那幾塊。
  if (state === undefined) {
    if (apiMode) renderFollowUpChoice();
    renderBookingTypeButtons();
    renderServices();
    renderSlots();
    return;
  }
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

// 讀取失敗只說一次、放在目前這一步；沒有網路時先請客人連上（Q3）。
let readFailure;
function loadFailed(error) {
  readFailure = error;
  noticeWithRetry(
    UNREAD[0],
    error.reason === 'OFFLINE' || !navigator.onLine
      ? '目前沒有網路，連上後再按「重試」。'
      : UNREAD[1],
    stateReadStatusAnchor()
  );
}

async function requestPatientState({ retry = false } = {}) {
  if (bookingSubmissionPending) return undefined;
  if (client === undefined) {
    if (retry) location.reload();
    return undefined;
  }
  const generation = ++stateReadGeneration;
  readFailure = undefined;
  if (apiMode) {
    stateReadPending = true;
    dataReady = false;
    clearedSlotId = selectedSlotId ?? clearedSlotId;
    selectedSlotId = undefined;
    if (state !== undefined) {
      state = { ...state, slots: [], appointments: [] };
      renderAll();
    } else renderServices();
    if (retry) message('正在重新載入診所預約資料。');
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
    }
    renderAll();
    loadFailed(error);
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
        if (!elements['booking-lookup-status'].hasAttribute('data-unsure'))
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
    calendar.date = undefined;
    calendar.month = undefined;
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
  message('時段讀取中，請稍候。');
  serviceWait = window.setTimeout(
    () => noticeWithRetry('時段讀取較久', UNREAD[1]),
    10_000
  );
});

document
  .querySelectorAll('[data-booking-back], #booking-slot-again')
  .forEach((button) =>
    button.addEventListener('click', (event) => {
      if (!bookingSubmissionPending)
        showStep(Number(button.dataset.bookingBack ?? 2), {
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

bindCalendar(calendar, renderSlots);

// 按下按鈕時，正在填的欄位會先失去焦點。這時就改紅字，下面的東西跟著移動，放開時已經
// 不在按鈕上，那一下就不算數。所以按著的時候先不改，這一下結束（click 之後）再補上。
// 觸控的 mousedown 在手指放開後才來，也在失去焦點之前，所以兩種都從 mousedown 算起。
let pressing = false;
let refreshAfterPress = false;
function refreshErrors() {
  refreshAfterPress = pressing;
  if (!pressing) updateSubmitState();
}
window.addEventListener('mousedown', (event) => {
  pressing = event.button === 0;
});
// 拖走才放開、按到一半被系統取消或切到別的視窗，都算結束。
for (const type of [
  'mouseup',
  'dragend',
  'pointercancel',
  'contextmenu',
  'blur'
])
  window.addEventListener(type, () =>
    setTimeout(() => {
      pressing = false;
      if (refreshAfterPress) refreshErrors();
    })
  );

for (const field of [...formFields, 'synthetic-confirmation'])
  elements[field].addEventListener('input', refreshErrors);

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
  if (elements['synthetic-confirmation'].checked) clearUnconfirmed();
  updateSubmitState();
});
// 離開欄位才提示該欄錯誤（on-blur）；輸入中只更新送出按鈕，避免邊打邊被罵。
for (const field of formFields)
  elements[field].addEventListener('blur', () => {
    touched.add(field);
    refreshErrors();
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
  return (redraw) => {
    pendingManagedOperations.delete(key);
    if (!currentPatientContext(context)) return;
    if (redraw) return renderManagedAppointments();
    // 做成了、結果也說過了：只讓按鈕可以按。重畫會把焦點再移一次，報讀就唸兩次。
    for (const button of elements['booking-lookup-results'].querySelectorAll(
      '[data-managed-cancel], [data-managed-reschedule]'
    ))
      button.toggleAttribute('disabled', false);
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
  if (chosenSlot() === undefined) {
    const again = /** @type {HTMLElement} */ (elements['booking-slot-again']);
    again.focus({ preventScroll: true });
    scrollToElement(again, 'center', header);
    if (unsureSends.size > 0)
      message(EARLIER_SEND, 'error', 'patient-submit-status');
    return;
  }
  const reuseReturn = hasReturnSession();
  // 測試版本那一格初診和回診都要勾（OWNER-ANSWERS-2026-12-27）。
  // 沒勾也一起標出來，不等其他欄位都填完才說。
  const unconfirmed = !elements['synthetic-confirmation'].checked;
  if (unconfirmed) {
    phrases(
      elements['synthetic-confirmation-error'],
      apiMode
        ? API_STORAGE_NOTICE.confirmationError
        : '請勾選此項才能送出：確認資料只保存在這台裝置的瀏覽器。'
    );
    elements['synthetic-confirmation-error'].hidden = false;
  }
  if (!reuseReturn) {
    // 送出時把每一欄都視為已造訪，錯誤一次講完，並把焦點帶到第一個問題欄位。
    for (const field of formFields) touched.add(field);
    const errors = showFieldErrors();
    const [firstProblem] = Object.keys(errors);
    if (firstProblem !== undefined) {
      const { input } = fieldUi(firstProblem);
      const target =
        (FIELD_INPUTS[firstProblem] ?? [])
          .map((id) => elements[id])
          .find((element) => element.closest('.has-error')) ?? elements[input];
      target.focus({ preventScroll: true });
      scrollToElement(target, 'center', header);
      message(
        notSent('還沒送出', '請看欄位下面的提示。'),
        'error',
        'patient-submit-status'
      );
      return;
    }
  }
  if (unconfirmed) {
    elements['synthetic-confirmation'].focus();
    message(
      notSent('還沒送出', '請先勾選資料保存的確認項目。'),
      'error',
      'patient-submit-status'
    );
    return;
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
        !elements['synthetic-confirmation'].checked
      ) {
        throw new Error(CONTENT_CHANGED);
      }
      // 送出後結果不明時，重新整理要接得回同一格（自己佔住的也算）。
      const startedAt = Date.now();
      keepProgress(startedAt);
      const key = JSON.stringify([context.session, request.body]);
      return client.request('/bookings', request).catch((error) => {
        const same = sameSend(startedAt, unsureSends.get(key));
        earlierOpen = unsureSends.size > (same ? 1 : 0);
        if (!error.retryable) {
          if (same) unsureSends.delete(key);
          if (error.settlesEarlier) unsureSends.delete('');
        } else if (!notReached(error))
          // 隔太久的重送是另一個請求：更早那一筆永遠不明，不能再歸零。
          unsureSends.set(
            key,
            same || !unsureSends.has(key) ? startedAt : -Infinity
          );
        // 明確約不到的這一格不必接回；更早那一筆不明的話還是要說。確定沒送到
        // （沒有網路、429）的還沒送過，重新整理後接回同一格。
        if (!error.retryable) keepProgress(unsureSends.size ? 0 : undefined);
        else if (!unsureSends.size) keepProgress('');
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
        // 先出完成頁；日曆按鈕的位置先留著，好了再補上。
        void setCalendarExports(completedAppointment, context);
        dropSlot(snapshot.slotId);
        showBookingCreated(result.startsAt, snapshot.bookingKind);
        renderAll();
        showBookingResult();
        clearReturnContact();
        void refreshGridLater(context);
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
      void setCalendarExports(completedAppointment, context);
      rememberPatient(appointment.patientId);
      showBookingCreated(appointment.startsAt, appointment.bookingKind);
      renderAll();
      showBookingResult();
      clearReturnContact();
    },
    // 逾時、5xx 結果不明：伺服器可能已建立預約，不能說「未送出」。
    failureMessage: (error) => {
      if (error.message === CONTENT_CHANGED)
        return unsureSends.size > 0
          ? `前一次送出的結果還不確定。請把內容改回原本的再按「送出預約」，或來電 ${CLINIC.phoneDisplay} 確認。`
          : '未送出預約：內容改過了，請按「送出預約」。';
      if (error.retryable && earlierOpen && !notReached(error))
        return `${EARLIER_SEND}這次有沒有送到也還不確定。`;
      return error.retryable &&
        !earlierOpen &&
        (unsureSends.size > 0 || !notReached(error))
        ? `還不確定有沒有約成。請按「重試」，不會重複${
            snapshot.bookingKind === 'follow_up'
              ? '，或先用「查詢／取消回診」確認。'
              : `；離開了請來電 ${CLINIC.phoneDisplay}。`
          }`
        : isSlotTaken(error)
          ? notSent('沒約到', '這個時段不能約了，請選別的。')
          : error.paused && unsureSends.size === 0
            ? failureWords(error)
            : notSent('未送出預約', failureWords(error));
    }
  });
});

// Export is needed only after a successful booking. A missing optional module
// must not turn a committed booking into an apparent failure.
async function setCalendarExports(appointment, context) {
  if (!currentPatientContext(context)) return;
  const google = /** @type {HTMLAnchorElement} */ (
    elements['add-to-google-calendar']
  );
  const missing = /** @type {HTMLElement} */ (elements['calendar-app-missing']);
  const clear = () => {
    google.hidden = true;
    missing.hidden = true;
    elements['booking-complete-reminder'].hidden = true;
    google.removeAttribute('href');
  };
  // 同一筆改期：按鈕一直留著，只換網址。收起來再打開，WebKit 會先量到比較短的頁面，
  // 把捲到下面的人往上帶。
  const renew =
    !google.hidden &&
    appointment !== undefined &&
    appointment !== completedAppointment &&
    appointment.id === completedAppointment?.id;
  completedAppointment = appointment;
  if (!renew) clear();
  if (appointment === undefined) return;
  // 提醒來自客人自己的日曆：按鈕出現才說，也不說成診所或系統會提醒。
  const reminder = /** @type {HTMLElement} */ (
    elements['booking-complete-reminder']
  );
  const below = () => elements['book-another'].getBoundingClientRect().top;
  // 按鈕不能按的時候也留著位置：晚一點補上或改說別的，下面的按鈕都不會移開。
  // 逗號後的 <wbr>：Safari 27.2 不在那裡換行，字放大時整段會比畫面寬。
  const show = (ready, first, rest) => {
    google.style.marginBottom = '';
    reminder.replaceChildren(first, document.createElement('wbr'), rest);
    reminder.hidden = google.hidden = false;
    google.style.visibility = ready ? '' : 'hidden';
    reminder.style.visibility = '';
  };
  const withButton = (ready) =>
    show(ready, '加入 Google 日曆，', '當天就會有提醒');
  const without = () => {
    if (completedAppointment !== appointment) return;
    const at = below();
    show(false, '行事曆目前無法加入，', '請自行記下預約時間。');
    google.style.marginBottom = `${at - below()}px`;
  };
  if (!renew) {
    withButton(false);
    reminder.style.visibility = 'hidden';
  }
  const late = setTimeout(without, 10_000);
  try {
    const { googleCalendarTarget } =
      await import('./modules/calendar-export.js');
    // 模組可能在成功畫面之後才到；只要畫面上還是同一筆預約就補上按鈕。
    if (completedAppointment !== appointment) return;
    missing.hidden = true;
    Object.assign(google, googleCalendarTarget(appointment));
    withButton(true);
  } catch {
    without();
  } finally {
    clearTimeout(late);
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
  if (found.unsure) restoredSlotId = found.slotId;
  calendar.date = found.date;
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
  restoredSlotId = undefined;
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
  clearUnconfirmed();
  verifiedReturnBooking = false;
  carriedReturnContact = false;
  selectedBookingType = 'initial';
  selectedSlotId = undefined;
  selectedServiceId = undefined;
  calendar.date = undefined;
  calendar.month = undefined;
  syncSelectedBookingType();
  renderAll();
  showStep(1, { focusHeading });
  message('已重新開始。');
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

// 卡片與改期、取消在查詢或建立預約之後才用到，延後載入；載好後這裡是「畫卡片」。
let drawCards;
let renderCards;
async function loadBookingCards() {
  const { createManagedCards, loadStyles } =
    await import('./modules/patient-managed-actions.js');
  drawCards ??= createManagedCards({
    apiMode,
    atMost3s,
    bindCalendar,
    capturePatientContext,
    currentPatientContext,
    currentReturnSession,
    drawCalendar,
    dropSlot,
    elements,
    failureWords,
    fillContact,
    isContractBooking,
    managedOperationPending,
    message,
    notReached,
    redrawInPlace,
    refreshGridLater,
    rememberManagedAppointment,
    renderSlots,
    runUiAction,
    sameSend,
    setCalendarExports,
    setComplete,
    // `draw` 把完成卡片換成改期或取消的結果；步驟條收掉，下面的內容會往上移。
    settleResult: (draw) => {
      const box = (element) => element.getBoundingClientRect();
      const inView =
        box(elements['booking-complete-heading']).bottom >
        // 文字放大時頁首不黏頂，會捲到畫面外面。
        Math.max(0, box(header).bottom);
      // 從頁面最上面算起，不從視窗算：換好的那一刻頁面會變短，WebKit 先把人往上帶，
      // 再用差的高度捲就扣了兩次。
      const from = window.scrollY;
      const end = () => box(bookingResultPanel).bottom + window.scrollY;
      const before = end();
      draw();
      // 等結果時關掉視窗、已經捲過標題的人，不把他拉回來，眼前的內容留在原地。
      if (inView || document.querySelector('#booking-management-dialog[open]'))
        settle(bookingResultPanel, 'instant');
      else moveBy(from + end() - before - window.scrollY);
    },
    shortWhen,
    whenHtml,
    get client() {
      return client;
    },
    get completed() {
      return completedAppointment;
    },
    get completedId() {
      return completedAppointmentId;
    },
    get dataReady() {
      return dataReady;
    },
    get invite() {
      return returnInvite;
    },
    get managed() {
      return managedAppointments;
    },
    set managed(next) {
      managedAppointments = next;
    },
    get slotsUnread() {
      return readFailure !== undefined || state?.slotsUnread === true;
    },
    get state() {
      return state;
    },
    set state(next) {
      state = next;
    },
    get verification() {
      return lastLookupVerification;
    }
  });
  renderCards = await drawCards;
  // 樣式可能還沒到；包起來才不會連它一起等。
  return { styles: loadStyles() };
}

function renderManagedAppointments() {
  const box = elements['booking-lookup-results'];
  if (returnInvite === undefined && managedAppointments.length === 0) {
    box.replaceChildren();
    elements['booking-management-dialog'].removeAttribute('data-lookup');
    return;
  }
  if (renderCards !== undefined) return renderCards();
  // 只補畫同一次查詢、仍開著的對話框：期間換了查詢，或對話框沒開（含剛建立
  // 預約時），畫面與訊息都不動；後一次查詢與重新打開時會各自再畫。
  const context = capturePatientContext();
  const onScreen = () =>
    elements['booking-management-dialog'].open &&
    currentPatientContext(context);
  loadBookingCards().then(
    ({ styles }) => {
      if (!onScreen()) return;
      // 卡片和它的樣式都到了，查詢表單才收起來：焦點原本在上面的，移到卡片。
      const inForm = () =>
        document.activeElement?.closest('#booking-lookup-form *');
      let lost = inForm();
      const follow = () => {
        if (!onScreen()) return;
        // 收起來的欄位可能已經被瀏覽器拿掉焦點。
        if (document.activeElement !== document.body) lost = inForm();
        if (lost && !lost.getClientRects().length)
          reveal('booking-lookup-status', lost);
      };
      renderManagedAppointments();
      follow();
      void styles.then(follow);
    },
    () =>
      onScreen() &&
      message(
        `無法顯示預約內容，請重新整理或來電 ${CLINIC.phoneDisplay}。`,
        'error',
        'booking-lookup-status'
      )
  );
}

function openBookingManagement(trigger, title = '查詢／取消回診') {
  if (bookingSubmissionPending) return;
  elements['booking-management-heading'].innerHTML = assertRenderable(
    title.replace('／', '／<span class="cut"></span>')
  );
  elements['booking-management-close'].setAttribute(
    'aria-label',
    `關閉${title}`
  );
  renderManagedAppointments();
  // 按「回診」進來是要填電話與生日：先前查到的卡片還在，表單也要看得到。
  elements['booking-management-dialog'].toggleAttribute(
    'data-lookup',
    trigger.dataset.bookingType !== undefined
  );
  bookingManagementReturnFocus = trigger;
  // 視窗裡也有同一句，頁面上的就收掉。
  if (elements['patient-status'].hasAttribute('data-retry')) message('');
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
  // 改期或取消還不知道結果的也留著。
  const status = /** @type {HTMLElement} */ (elements['booking-lookup-status']);
  if (status.dataset.state === 'error' && !status.hasAttribute('data-unsure')) {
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
  // 欄位留著客人打的樣子，只有送出去的整理過。
  verification.phone = lookupPhone(verification.phone);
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
  let asked;
  // 查到的就是完成頁那一筆：時間或狀態不同就跟著換。
  const followCompleted = () => {
    const found = managedAppointments.find(
      ({ id }) => id === completedAppointmentId
    );
    if (found !== undefined)
      loadBookingCards()
        .then(() =>
          renderCards.show(found.id, asked, {
            startsAt: found.startsAt,
            cancelled: found.status === 'cancelled'
          })
        )
        .catch(() => {});
  };
  await runUiAction({
    control,
    pendingLabel: '查詢中…',
    pendingMessage: '正在查詢回診。',
    anchorId: 'booking-lookup-status',
    context,
    action: async () => {
      asked = renderCards?.asked() ?? 0;
      // 與查詢同時下載卡片，通常結果一到就能畫出並移入焦點。3 秒沒到就先顯示
      // 結果訊息；補畫與載不到由繪製那邊處理。
      // 沒有網路就先不抓：抓失敗的模組瀏覽器會記住，連上後按「重試」也畫不出來。
      const cards =
        navigator.onLine && atMost3s(loadBookingCards().catch(() => {}));
      // 接著約回診帶的是送去查的那一種寫法。
      typedContact[0] = verification.phone;
      const result = await client.request('/patient/bookings/lookup', {
        method: 'POST',
        body: JSON.stringify(verification)
      });
      if (apiMode) {
        // 回了成功、內容卻是空的、斷掉或看不懂：不知道有沒有，不能說找不到。
        const unread = () => httpTransportError({ status: 503 });
        if (!result?.sessionId) throw unread();
        if (result.sessionId !== currentReturnSession())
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
              throw unread();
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
          throw unread();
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
        // 可以再約，表示先前那一筆已經不算數：完成頁還寫著它的話，看它現在的樣子。
        const id = completedAppointmentId;
        if (id !== undefined)
          client
            .request(`/bookings/${id}`)
            .then(async (now) => {
              if (now?.status !== 'cancelled') return;
              await loadBookingCards();
              if (currentPatientContext(context))
                await renderCards.show(id, asked, {
                  startsAt: now.startsAt,
                  cancelled: true
                });
            })
            .catch(() => {});
        return;
      }
      if (isContractBooking(result)) {
        lastLookupVerification = {};
        // 查到回診了：先前送出回診、結果不明的，答案就是這一筆。初診的不動。
        if (result.bookingKind === 'follow_up')
          for (const key of unsureSends.keys())
            if (key.includes('bookingKind\\":\\"follow_up'))
              unsureSends.delete(key);
        rememberManagedAppointment(managedFromContract(result));
        message('找到 1 筆預約。', 'found', 'booking-lookup-status');
        followCompleted();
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
      followCompleted();
    },
    // 逾時、429、5xx 是服務問題，不是「查無預約」。
    failureMessage: (error) =>
      error.retryable ? failureWords(error) : PATIENT_LOOKUP_ERROR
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
  calendar.date = undefined;
  calendar.month = undefined;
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

document.querySelector('.skip-link').addEventListener('click', (event) => {
  event.preventDefault();
  window.location.hash = 'patient-main';
  elements['patient-main'].focus({ preventScroll: true });
});

// 鍵名從 state-schema 匯入，不再抄一份字串：SCHEMA_VERSION 一改，抄本就會對不
// 上，而症狀是「另一個分頁改了資料這裡卻不更新」——沒有錯誤、沒有紅字，只是靜
// 靜地不同步（v4→v5 當下就發生了）。
window.addEventListener('storage', async (event) => {
  if (wrongAddress || event.key !== storageKey) return;
  const refreshed = await requestPatientState();
  if (refreshed === undefined) return;
  if (refreshed.maintenanceActive) message('預約系統已進入維護，請稍後再試。');
});

function applyLocalStorageNotices() {
  phrases(elements['patient-preview-warning'], LOCAL_STORAGE_NOTICE.warning);
  phrases(
    elements['synthetic-confirmation-text'],
    LOCAL_STORAGE_NOTICE.confirmation
  );
}

const environmentBadge = document.querySelector('.environment-badge');
if (apiMode) {
  environmentBadge.lastChild.textContent = '內部測試';
  elements['patient-env-boundary'].textContent = '內部測試頁面 · 非正式上線';
  phrases(elements['patient-preview-warning'], API_STORAGE_NOTICE.warning);
  phrases(
    elements['synthetic-confirmation-text'],
    API_STORAGE_NOTICE.confirmation
  );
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
browserKeepsPlace(false);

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
    `<div><strong>線上預約<wbr>測試中：</strong><span>${API_STORAGE_NOTICE.announcement}</span></div>`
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
if (!wrongAddress)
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
    loadFailed(error);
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
