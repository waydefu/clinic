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
import { fieldErrors } from './modules/patient-registry.js';
import {
  PATIENT_LOOKUP_ERROR,
  patientCancellationEligibility,
  patientRescheduleTargets
} from './modules/patient-booking-management.js';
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
  groupSlotsByDate
} from './modules/ui-format.js';
import { apiClient } from './modules/api-client.js';
import {
  isInternalTestBookingEnabled,
  resolveApiClient
} from './modules/api-client.js';
import { runPendingAction } from './modules/async-action.js';

const identityKeyStorage = 'beauessence_patient_last_identity';
const isOnline = !['127.0.0.1', 'localhost'].includes(window.location.hostname);
// 資料去向的告知（AUD-15）。patient.html 內的預設文字是「本機模式」：資料只在
// 這台瀏覽器（沒有 JavaScript 時也正確）。API 模式（內部測試路由）會把資料送到
// 診所的測試伺服器，同樣那幾句就必須換掉，不能照樣說「只存瀏覽器」。
const apiMode = isInternalTestBookingEnabled();
const API_STORAGE_NOTICE = {
  warning:
    '合成測試預覽｜勿填真實患者或健康資料；測試資料會送到診所的測試伺服器。',
  confirmation: '我了解此頁為測試版本，填寫的資料會送到診所的測試伺服器。',
  confirmationError: '請勾選此項才能送出：確認資料會送到診所的測試伺服器。',
  announcement: '目前為測試版本，輸入的資料會送到診所的測試伺服器。'
};
const elements = Object.fromEntries(
  [...document.querySelectorAll('[id]')].map((element) => [element.id, element])
);
// 後備文案只給「JS 沒跑」與「載入失敗」；模組一執行就先收起來，失敗時再打開。
elements['booking-fallback'].hidden = true;
const panels = [...document.querySelectorAll('[data-booking-step]')];
const indicators = [...document.querySelectorAll('[data-step-indicator]')];
const bookingResultPanel = document.querySelector('[data-booking-result]');

let client = apiClient;
let state;
let selectedBookingType = 'initial';
let selectedServiceId;
let selectedSlotId;
let completedAppointmentId;
let completedAppointment;
let calendarExport;
let activeSlotDate;
let activeSlotMonth;
let managedAppointments = [];
let lastLookupVerification;
let bookingManagementReturnFocus;
let verifiedReturnBooking = false;
let bookingSubmissionPending = false;
let managedConfirmationPending = false;
let patientContextGeneration = 0;
const pendingManagedOperations = new Set();
let gridRefreshGeneration = 0;
// 先繪製固定選項預留版面；資料到達才啟用。
let dataReady = false;
let stateReadPending = false;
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
    slotId: extras.slotId ?? result.slotId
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
  const { slots } = await refreshPublishedOccupancy(
    (path) => client.request(path),
    state
  );
  // Refresh public occupancy only, never the captured patient state.
  if (
    currentPatientContext(context) &&
    readGeneration === stateReadGeneration &&
    generation === gridRefreshGeneration
  )
    state = { ...state, slots };
}

// 主流程 status 唯一播報；modal 內改由 lookup status 播報。
let inlineStatus;
function message(text, tone = 'info', anchorId, retry) {
  const dialog = elements['booking-management-dialog'];
  const inLookup = dialog.open && anchorId === 'booking-lookup-status';
  if (!inLookup) {
    elements['patient-status'].textContent = text;
    elements['patient-status'].dataset.state = tone;
  }
  const target = anchorId === undefined ? undefined : elements[anchorId];
  if (inlineStatus !== undefined && inlineStatus !== target) {
    inlineStatus.hidden = true;
    inlineStatus.textContent = '';
  }
  inlineStatus = target;
  if (target !== undefined) {
    target.textContent = text;
    target.dataset.state = tone;
    target.hidden = false;
  }
  const retryTarget = target ?? elements['patient-status'];
  if (retry !== undefined) {
    const retryButton = document.createElement('button');
    retryButton.className = 'button button-tertiary inline-retry';
    retryButton.type = 'button';
    retryButton.textContent = '重試';
    retryButton.addEventListener('click', async () => {
      await retry();
    });
    retryTarget.append(' ', retryButton);
  }
}

async function runUiAction({
  control,
  pendingLabel,
  pendingMessage,
  anchorId,
  action,
  onSuccess,
  failureMessage = (error) => error.message,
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
    message(failureMessage(outcome.error), 'error', anchorId, retry);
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

function showStep(step, { focusHeading = true, scroll = true } = {}) {
  // 回診 session 有效時第 3 步不要身分欄位（送出時本來就略過）。
  elements['patient-identity-section'].hidden = hasReturnSession();
  bookingResultPanel.hidden = true;
  document.body.dataset.bookingFlowStep = String(step);
  elements['patient-hero'].hidden = step !== 1;
  elements['patient-preview-warning'].hidden = step !== 1;
  // 步驟二、三就地顯示狀態；上方只供報讀。
  elements['patient-status'].classList.toggle('visually-hidden', step !== 1);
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
  const panel = document.querySelector(`[data-booking-step="${step}"]`);
  if (scroll && panel !== null) {
    const bounds = panel.getBoundingClientRect();
    const outsideUsefulViewport =
      bounds.top < 0 || bounds.top > window.innerHeight * 0.72;
    if (outsideUsefulViewport) {
      panel.scrollIntoView({
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
          ? 'auto'
          : 'smooth',
        block: 'start'
      });
    }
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
  // 標記，於是頁首連同「查詢／取消預約」在 375px 一起消失，患者剛訂完就找不到
  // 取消入口，只能重新整理。改成獨立的結果標記，讓那三條規則不再命中。
  document.body.dataset.bookingFlowStep = 'result';
  elements['patient-hero'].hidden = true;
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
  bookingResultPanel.scrollIntoView({
    behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ? 'auto'
      : 'smooth',
    block: 'start'
  });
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
  // 預約步驟只保留當下操作，門診時間統一由每一步都能到達的頁尾承接。
  if (elements['patient-hours-footer'] !== undefined)
    elements['patient-hours-footer'].textContent = summary;
}

function renderWorkspace() {
  const a = state.workspace.announcement;
  elements['patient-announcement'].hidden = a.status !== 'published';
  elements['patient-announcement'].innerHTML = assertRenderable(
    a.status === 'published'
      ? `<div><strong>${escapeHtml(a.title)}</strong><span>${escapeHtml(apiMode && a.body === DEFAULT_ANNOUNCEMENT_BODY ? API_STORAGE_NOTICE.announcement : a.body)}</span></div>`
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
      ? `預計恢復：${m.resumeAt.replace('T', ' ')}（Asia/Taipei）`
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
  if (apiMode && !verifiedReturnBooking) {
    elements['follow-up-choice-status'].textContent =
      '回診狀態：請先確認身分，系統才會確認是否可安排回診。';
    return;
  }
  elements['follow-up-choice-status'].textContent =
    followUp === undefined && !verifiedReturnBooking
      ? '回診狀態：目前沒有可預約的回診。醫師看診後若安排回診，這裡會自動開放。'
      : followUp === undefined
        ? '回診狀態：已確認回診身分，這次請改約回診；初診暫不開放。'
        : `回診狀態：醫師已登錄回診指示（建議 ${followUp.dueDate}${followUp.dueTime ? ` ${followUp.dueTime}` : ''}），這次請改約回診；初診暫不開放。`;
}

function renderServices() {
  elements['patient-services'].innerHTML = assertRenderable(
    PATIENT_SERVICES.map(
      (service) =>
        `<button class="service-choice${service.id === selectedServiceId ? ' is-selected' : ''}" type="button" data-service="${escapeHtml(service.id)}" aria-pressed="${service.id === selectedServiceId}"${dataReady ? '' : ' disabled'}><strong>${escapeHtml(service.label)}</strong><span>${escapeHtml(service.note)}</span></button>`
    ).join('')
  );
}

// P2：已確認需回診者停用初診；資料載入前一律禁用按鈕。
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
    // 資料還沒到就按，處理器會去讀還不存在的時段。停用比讓它安靜失敗誠實。
    // 資料到齊後改由回診狀態決定：兩顆之中永遠只有一顆可按，理由寫在
    // #follow-up-choice-status，兩顆都以 aria-describedby 指向它。
    button.disabled = !dataReady || !available[kind];
  });
}

// 「關於這次門診」的可複選標籤。選項是常數，畫一次就好——重畫會清掉使用者
// 已經勾好的選擇。
function renderPatientTags() {
  elements['patient-request-tags'].innerHTML = assertRenderable(
    renderTagOptions(PATIENT_REQUEST_TAGS, [], { data: 'data-request-tag' })
  );
}

const patientContactIcons = Object.freeze({
  電話: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 3h3l1.5 4-2 1.5a15 15 0 0 0 6 6l1.5-2 4 1.5v3a4 4 0 0 1-4 4C9.3 20.2 3.8 14.7 3 7a4 4 0 0 1 4-4Z"/></svg>',
  LINE: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11.5c0 4.1-3.8 7.5-8.5 7.5-.8 0-1.7-.1-2.4-.3L5 21l1.2-3.5C4.2 16.1 3 13.9 3 11.5 3 7.4 6.8 4 11.5 4S20 7.4 20 11.5Z"/><path d="M7.5 10v3h1.7m1-3v3m1.2-3v3m0-3 2 3v-3m1.2 0h2v3h-2m0-1.5h1.6"/></svg>',
  Instagram:
    '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.5" cy="6.5" r="1" fill="currentColor" stroke="none"/></svg>',
  Messenger:
    '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.5 8.5 0 0 1-12.4 7.6L4 21l1.2-4A8.5 8.5 0 1 1 21 11.5Z"/><path d="m8 14 3-3 2 2 3-3"/></svg>',
  Facebook:
    '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M13.5 20v-7h2.4l.4-3h-2.8V8.5c0-.9.3-1.5 1.6-1.5h1.4V4.3c-.5-.1-1.3-.2-2.2-.2-2.3 0-3.8 1.4-3.8 4V10H8v3h2.5v7"/></svg>'
});

// 社群圖示的圓底是各平台的官方色（2026-10-25，負責人：「預約頁社群圖補上顏色」），
// 由 clinic-booking.css 依 `patient-contact-link--<平台>` 畫在 svg 本身；Instagram 的
// 官方漸層不能當 SVG 填色，所以圓底一律交給 CSS，svg 裡不再畫圓。
const SOCIAL_KEYS = Object.freeze({
  LINE: 'line',
  Instagram: 'instagram',
  Messenger: 'messenger',
  Facebook: 'facebook'
});

function patientContactIcon(label, { round = false } = {}) {
  const icon = patientContactIcons[label] ?? '';
  if (!round) return icon;
  return icon.replace(
    'viewBox="0 0 24 24" width="20" height="20"',
    'viewBox="-12 -12 48 48" width="48" height="48"'
  );
}

function renderPatientContactLinks() {
  const compact = matchMedia('(hover: hover) and (pointer: fine)').matches;
  const socialLinks = CLINIC.socialLinks
    .map(({ label, href }) =>
      compact
        ? `<a class="brand patient-contact-link patient-contact-link--${SOCIAL_KEYS[label] ?? 'other'}" href="${escapeHtml(href)}" target="_blank" rel="noreferrer" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${patientContactIcon(label, { round: true })}</a>`
        : `<a class="button button-secondary patient-contact-link patient-contact-link--${SOCIAL_KEYS[label] ?? 'other'}" href="${escapeHtml(href)}" target="_blank" rel="noreferrer" aria-label="${escapeHtml(label)}">${patientContactIcon(label)}&nbsp;<span>${escapeHtml(label)}</span></a>`
    )
    .join('');
  const socialLayout = compact
    ? 'booking-social-fallback patient-contact-socials'
    : 'patient-contact-grid patient-contact-socials';
  elements['patient-contact-options'].innerHTML = assertRenderable(
    `<strong>需要其他協助？</strong><p>急事請直接來電；社群訊息可能無法即時回覆，也不會自動送出或更改預約。</p><a class="button button-primary patient-contact-link patient-contact-phone" href="${escapeHtml(CLINIC.phoneHref)}">${patientContactIcon('電話')}&nbsp;<span>${escapeHtml(CLINIC.phoneDisplay)}</span></a><span>其他聯絡方式</span><div class="${socialLayout}" data-contact-layout="${compact ? 'compact' : 'labeled'}" aria-label="其他聯絡方式">${socialLinks}</div>`
  );
}

function checkedTagIds(containerId, attribute) {
  return [
    ...elements[containerId].querySelectorAll(`[${attribute}]:checked`)
  ].map((input) => input.getAttribute(attribute));
}

function availableSlots() {
  if (!dataReady) return [];
  return state.slots
    .filter(
      (slot) =>
        slot.reservationId === undefined &&
        slot.kind === selectedBookingType &&
        isUpcomingSlot(slot)
    )
    .sort((left, right) =>
      String(left.startsAt).localeCompare(String(right.startsAt))
    );
}

// 第 2 步顯示目前的類型與項目：選錯的人在這裡就會發現，
// 並知道可以按「返回類型與項目」重選，不必等到最後一步。
function renderBookingContext() {
  const service = selectedService();
  elements['booking-context'].textContent =
    `目前選擇：${BOOKING_KIND_LABELS[selectedBookingType]}${service ? ` · ${service.label}` : ''}。選錯了嗎？可按上方「返回類型與項目」重選。`;
}

function renderDayGroup(group) {
  const periods = [
    { label: '上午', accepts: (hour) => hour < 12 },
    { label: '中午', accepts: (hour) => hour >= 12 && hour < 17 },
    { label: '晚間', accepts: (hour) => hour >= 17 }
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
          return `<button class="slot-chip${selected ? ' is-selected' : ''}" type="button" data-patient-slot="${escapeHtml(slot.id)}" aria-pressed="${selected}">${escapeHtml(formatTime(slot.startsAt))}${selected ? '<span class="slot-chip-mark" aria-hidden="true">✓</span>' : ''}</button>`;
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

function compactDateLabel(dateKey) {
  const [, month, day] = dateKey.split('-');
  const weekday = new Date(`${dateKey}T12:00:00Z`).getUTCDay();
  return {
    weekday: WEEKDAY_LABELS[weekday],
    date: `${Number(month)}/${Number(day)}`
  };
}

function renderSlots() {
  renderBookingContext();
  const slots = availableSlots();
  elements['slot-choice-description'].textContent =
    selectedBookingType === 'follow_up'
      ? '回診開放每小時 15 分與 45 分，時間以 Asia/Taipei（台北時間）顯示。'
      : '初診開放整點與 30 分，時間以 Asia/Taipei（台北時間）顯示。';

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
        return `<button class="patient-slot-month" type="button" role="tab" data-slot-month="${escapeHtml(month)}" aria-selected="${selected}" tabindex="${selected ? '0' : '-1'}">${escapeHtml(monthLabel(month))}</button>`;
      })
      .join('')
  );
  elements['patient-slot-dates'].innerHTML = assertRenderable(
    monthGroups
      .map((group) => {
        const selected = group.key === activeSlotDate;
        const label = compactDateLabel(group.key);
        return `<button class="patient-slot-date" type="button" role="tab" data-slot-date="${escapeHtml(group.key)}" aria-label="${escapeHtml(group.label)}，${group.slots.length} 個時段" aria-selected="${selected}" tabindex="${selected ? '0' : '-1'}"><strong>${escapeHtml(label.weekday)}</strong><span>${escapeHtml(label.date)}</span><small>${group.slots.length} 個時段${selected ? ' · ✓ 已選' : ''}</small></button>`;
      })
      .join('')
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
  elements['booking-confirmation-summary'].textContent =
    `${CLINIC.name} · ${BOOKING_KIND_LABELS[selectedBookingType]} · ${selectedService()?.label ?? ''} · ${formatFullDate(slot.startsAt)} ${formatTime(slot.startsAt)}（台北時間）`;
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

function patientIntake() {
  return { ...patientInput(), privacyConsent: true };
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
  const errors = fieldErrors(patientInput());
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
  return errors;
}

// 送出鈕刻意保持可按。停用的按鈕不會說明「為什麼不能按」，使用者只能自己猜；
// 改為按下後把問題逐欄指出來，並把焦點帶到第一個要修正的地方。
function updateSubmitState() {
  showFieldErrors();
  const { name, phone } = patientInput();
  elements['booking-contact-summary'].textContent = hasReturnSession()
    ? '聯絡資料：已確認回診身分，沿用原聯絡資料。'
    : `聯絡資料：${name.trim() ? '已填寫姓名' : '尚未填寫姓名'}；${phone.trim() ? '電話末四碼 ' + phone.replace(/\D/g, '').slice(-4) : '尚未填寫電話'}`;
}

function statusLabel(status) {
  return (
    {
      confirmed: '預約成立',
      arrived: '已到診',
      completed: '已完成到診',
      cancelled: '已取消',
      no_show: '未到',
      cancellation_requested: '取消處理中'
    }[status] ?? status
  );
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
  if (step !== '2') {
    elements['patient-status'].classList.remove('visually-hidden');
    return undefined;
  }
  return 'patient-read-status';
}

async function requestPatientState({ retry = false } = {}) {
  if (bookingSubmissionPending) return undefined;
  const generation = ++stateReadGeneration;
  if (apiMode) {
    stateReadPending = true;
    dataReady = false;
    selectedSlotId = undefined;
    if (state !== undefined) {
      state = { ...state, slots: [], appointments: [] };
      renderAll();
    }
    if (retry) message('正在重新載入診所預約資料。', 'info');
  }

  try {
    const loaded = await client.request('/state');
    if (generation !== stateReadGeneration) return undefined;
    state = loaded;
    stateReadPending = false;
    dataReady = true;
    elements['booking-fallback'].hidden = true;
    if (loaded.returnSessionExpired === true && !currentReturnSession()) {
      recoverExpiredReturnSession();

      return state;
    }
    renderAll();
    if (apiMode && retry) message('已重新載入診所預約資料。', 'success');
    return state;
  } catch (error) {
    if (generation !== stateReadGeneration) return undefined;
    stateReadPending = false;
    elements['booking-fallback'].hidden = false;
    if (!apiMode) throw error;
    dataReady = false;
    if (state !== undefined) {
      state = { ...state, slots: [], appointments: [] };
      renderAll();
    } else {
      elements['patient-booking-app'].hidden = false;
      renderBookingTypeButtons();
      renderServices();
      renderSlots();
    }
    const detail =
      error instanceof Error && error.message !== ''
        ? error.message
        : '請稍後再試。';
    message(
      `無法載入診所預約資料：${detail}`,
      'error',
      stateReadStatusAnchor(),
      () => requestPatientState({ retry: true })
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
        openBookingManagement(button);
        message(
          '請先以手機號碼與生日確認回診身分。',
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

elements['patient-services'].addEventListener('click', (event) => {
  if (bookingSubmissionPending) return;
  const button = event.target.closest('[data-service]');
  if (button === null) return;
  selectedServiceId = button.dataset.service;
  renderServices();
  renderSlots();
  showStep(2);
  message('請選擇看診時段。', 'success');
});

document.querySelectorAll('[data-booking-back]').forEach((button) =>
  button.addEventListener('click', () => {
    if (!bookingSubmissionPending) showStep(Number(button.dataset.bookingBack));
  })
);

elements['patient-slots'].addEventListener('click', (event) => {
  if (bookingSubmissionPending) return;
  const button = event.target.closest('[data-patient-slot]');
  if (button === null) return;
  selectedSlotId = button.dataset.patientSlot;
  renderSlots();
  renderConfirmation();
  showStep(3);
});

elements['patient-slot-dates'].addEventListener('click', (event) => {
  if (bookingSubmissionPending) return;
  const button = event.target.closest('[data-slot-date]');
  if (button === null) return;
  activeSlotDate = button.dataset.slotDate;
  renderSlots();
});

elements['patient-slot-months'].addEventListener('click', (event) => {
  if (bookingSubmissionPending) return;
  const button = event.target.closest('[data-slot-month]');
  if (button === null) return;
  activeSlotMonth = button.dataset.slotMonth;
  activeSlotDate = undefined;
  renderSlots();
});

elements['patient-slot-dates'].addEventListener('keydown', (event) => {
  if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
  const tabs = [
    ...elements['patient-slot-dates'].querySelectorAll('[data-slot-date]')
  ];
  const current = tabs.indexOf(document.activeElement);
  if (current === -1) return;
  event.preventDefault();
  const offset = event.key === 'ArrowRight' ? 1 : -1;
  const target = tabs[(current + offset + tabs.length) % tabs.length];
  activeSlotDate = target.dataset.slotDate;
  renderSlots();
  elements['patient-slot-dates']
    .querySelector(`[data-slot-date="${activeSlotDate}"]`)
    ?.focus();
});

elements['patient-slot-months'].addEventListener('keydown', (event) => {
  if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
  const tabs = [
    ...elements['patient-slot-months'].querySelectorAll('[data-slot-month]')
  ];
  const current = tabs.indexOf(document.activeElement);
  if (current === -1) return;
  event.preventDefault();
  const offset = event.key === 'ArrowRight' ? 1 : -1;
  const target = tabs[(current + offset + tabs.length) % tabs.length];
  activeSlotMonth = target.dataset.slotMonth;
  activeSlotDate = undefined;
  renderSlots();
  elements['patient-slot-months']
    .querySelector(`[data-slot-month="${activeSlotMonth}"]`)
    ?.focus();
});

for (const field of [
  ...formFields,
  'synthetic-confirmation',
  'privacy-consent'
])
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
  void openPolicyDialog({
    onRead: () => {
      elements['privacy-consent'].checked = true;
      elements['privacy-consent-error'].hidden = true;
      elements['privacy-consent-error'].textContent = '';
      updateSubmitState();
      message('已標記為讀過告知草稿；系統未保存正式同意紀錄。', 'success');
    }
  }).catch(() => {
    window.location.assign(elements['open-privacy-policy'].href);
  });
});

// 從政策頁按「已閱讀草稿，回到預約」回來時帶著 ?notice-read=1。
//
// 政策頁刻意沒有任何指令碼，所以 UI 閱讀狀態只能靠網址帶回來。勾選是**看得見
// 地**被打勾，而且隨時可以取消。旗標本身不含任何個人資料，也不是正式同意或
// 告知證據；目前沒有保存政策版本、顯示時間或接受紀錄。
//
// 讀完就把它從網址上抹掉：留著會讓重新整理或分享出去的連結永遠自帶已讀狀態。
function applyNoticeReadFromUrl() {
  const url = new URL(window.location.href);
  if (url.searchParams.get('notice-read') !== '1') return;
  elements['privacy-consent'].checked = true;
  elements['privacy-consent-error'].hidden = true;
  url.searchParams.delete('notice-read');
  window.history.replaceState(
    {},
    '',
    `${url.pathname}${url.search}${url.hash}`
  );
  message(
    '已套用測試用的「已閱讀草稿」勾選；系統未保存正式同意紀錄。',
    'success'
  );
}
elements['privacy-consent'].addEventListener('change', () => {
  if (elements['privacy-consent'].checked) {
    elements['privacy-consent-error'].hidden = true;
    elements['privacy-consent-error'].textContent = '';
  }
  updateSubmitState();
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

function currentReturnSession() {
  try {
    return window.sessionStorage.getItem('itrs');
  } catch {
    return null;
  }
}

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

elements['patient-booking-form'].addEventListener('submit', async (event) => {
  event.preventDefault();
  if (bookingSubmissionPending) return;
  if (apiMode && selectedBookingType === 'follow_up' && !hasReturnSession()) {
    recoverExpiredReturnSession();
    return;
  }
  if (apiMode && (!dataReady || selectedSlotId === undefined)) {
    message(
      '未送出預約：請重新載入門診時段後再選擇。',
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
      target.focus();
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      message(
        '尚未送出：有欄位需要修正，請看欄位下方的提示。',
        'error',
        'patient-submit-status'
      );
      return;
    }
    if (!elements['privacy-consent'].checked) {
      elements['privacy-consent-error'].textContent =
        '請先閱讀個人資料蒐集告知草稿並勾選確認。';
      elements['privacy-consent-error'].hidden = false;
      elements['privacy-consent'].focus();
      message(
        '尚未送出：請先閱讀個人資料蒐集告知草稿並勾選確認。',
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
        '尚未送出：請先勾選資料保存的確認項目。',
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
        : { patient: patientInput(), intake: patientIntake() }),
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
        (!reuseReturn &&
          (!elements['privacy-consent'].checked ||
            !elements['synthetic-confirmation'].checked))
      ) {
        throw new Error('預約內容已變更，請先確認原請求結果再送出。');
      }
      return client.request('/bookings', request);
    },
    onSuccess: async (result) => {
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
        await setCalendarExports(completedAppointment, context);
        if (!currentPatientContext(context)) return;
        elements['booking-complete-mark'].textContent = '✓';
        elements['booking-complete-eyebrow'].textContent = 'BOOKING COMPLETE';
        elements['booking-complete-heading'].textContent = '預約已建立';
        elements['booking-complete-description'].textContent =
          '請於門診時間前十分鐘抵達櫃台。';
        elements['booking-complete-reminder'].hidden = false;
        elements['booking-result'].innerHTML = assertRenderable(
          `<strong>${escapeHtml(formatFullDate(result.startsAt))} ${escapeHtml(formatTime(result.startsAt))}</strong><span>${escapeHtml(itemLabel)}</span>`
        );
        await refreshPublishedGrid(context);
        if (!currentPatientContext(context)) return;
        renderAll();
        showBookingResult();
        message(
          `預約已建立：${formatFullDate(result.startsAt)} ${formatTime(result.startsAt)}。`,
          'success'
        );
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
      await setCalendarExports(completedAppointment, context);
      if (!currentPatientContext(context)) return;
      rememberPatient(appointment.patientId);
      elements['booking-complete-mark'].textContent = '✓';
      elements['booking-complete-eyebrow'].textContent = 'BOOKING COMPLETE';
      elements['booking-complete-heading'].textContent = '預約已建立';
      elements['booking-complete-description'].textContent =
        '請於門診時間前十分鐘抵達櫃台。資料仍只保存在目前瀏覽器。';
      elements['booking-complete-reminder'].hidden = false;
      elements['booking-result'].innerHTML = assertRenderable(
        `<strong>${escapeHtml(formatFullDate(appointment.startsAt))} ${escapeHtml(formatTime(appointment.startsAt))}</strong><span>${escapeHtml(appointment.itemLabel)}</span>`
      );
      renderAll();
      showBookingResult();
      message(
        `預約已建立：${formatFullDate(appointment.startsAt)} ${formatTime(appointment.startsAt)}。`,
        'success'
      );
    },
    failureMessage: (error) => `未送出預約：${error.message}`
  });
});

elements['add-to-calendar'].addEventListener('click', () => {
  if (completedAppointment === undefined || calendarExport === undefined)
    return;
  calendarExport.downloadIcs(completedAppointment);
  message('行事曆檔案已下載，開啟後即可加入。', 'success');
});

// Export is needed only after a successful booking. A missing optional module
// must not turn a committed booking into an apparent failure.
async function setCalendarExports(appointment, context) {
  if (!currentPatientContext(context)) return;
  completedAppointment = appointment;
  const google = elements['add-to-google-calendar'];
  const download = elements['add-to-calendar'];
  google.hidden = true;
  download.hidden = true;
  download.disabled = true;
  google.removeAttribute('href');
  if (appointment === undefined) return;
  try {
    calendarExport ??= await import('./modules/calendar-export.js');
    if (completedAppointment !== appointment || !currentPatientContext(context))
      return;
    google.href = calendarExport.buildGoogleCalendarUrl(appointment);
    google.hidden = false;
    download.hidden = false;
    download.disabled = false;
    elements['booking-complete-reminder'].textContent =
      '若未加入行事曆，系統不會再發出任何提醒。';
  } catch {
    if (completedAppointment !== appointment || !currentPatientContext(context))
      return;
    elements['booking-complete-reminder'].textContent =
      '行事曆目前無法加入，請自行記下預約時間。';
  }
}

function restartBooking({ focusHeading = true } = {}) {
  if (apiMode) client.clearPatientContext?.();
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
  selectedBookingType = 'initial';
  selectedSlotId = undefined;
  selectedServiceId = undefined;
  activeSlotDate = undefined;
  activeSlotMonth = undefined;
  syncSelectedBookingType();
  renderAll();
  showStep(1, { focusHeading });
}

for (const id of ['book-another', 'booking-restart']) {
  elements[id].addEventListener('click', () => {
    if (!bookingSubmissionPending) restartBooking();
  });
}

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

function renderManagedAppointments() {
  elements['booking-lookup-results'].innerHTML = assertRenderable(
    managedAppointments
      .map((appointment) => {
        const eligibility = patientCancellationEligibility(
          appointment,
          Date.now()
        );
        const status = statusLabel(appointment.status);
        const canManage = !apiMode || Boolean(currentReturnSession());
        const pending = managedOperationPending(appointment.id);
        const cancelAction =
          eligibility.allowed && !canManage
            ? `<p>目前沒有可用的線上身分確認，取消或改期請<a href="${escapeHtml(CLINIC.phoneHref)}">來電診所 ${escapeHtml(CLINIC.phoneDisplay)}</a>。</p>`
            : eligibility.allowed
              ? `<button class="button button-primary" type="button" data-managed-cancel="${escapeHtml(appointment.id)}" ${pending ? 'disabled' : ''}>取消這筆預約</button>`
              : ['phone_required', 'time_unavailable'].includes(
                    eligibility.code
                  )
                ? cancellationContactFallback()
                : '';
        const targets =
          eligibility.allowed && canManage && dataReady
            ? patientRescheduleTargets(state, appointment, Date.now())
            : [];
        const rescheduleAction =
          eligibility.allowed && targets.length > 0
            ? `<div class="booking-lookup-reschedule"><label>改期時段<select name="targetSlotId" data-managed-reschedule-slot="${escapeHtml(appointment.id)}" ${pending ? 'disabled' : ''}><option value="">請選擇新時段</option>${targets
                .map(
                  (slot) =>
                    `<option value="${escapeHtml(slot.id)}">${escapeHtml(formatFullDate(slot.startsAt))} ${escapeHtml(formatTime(slot.startsAt))}</option>`
                )
                .join(
                  ''
                )}</select></label><button class="button button-secondary" type="button" data-managed-reschedule="${escapeHtml(appointment.id)}" ${pending ? 'disabled' : ''}>改期</button></div>`
            : '';
        return `<article class="booking-lookup-card"><div class="booking-lookup-card-heading"><strong>${escapeHtml(formatFullDate(appointment.startsAt))} ${escapeHtml(formatTime(appointment.startsAt))}</strong><span class="status-chip status-${escapeHtml(appointment.status)}">${escapeHtml(status)}</span></div><span>${escapeHtml(BOOKING_KIND_LABELS[appointment.bookingKind] ?? '')} · ${escapeHtml(appointment.itemLabel)}</span><span class="code">預約末碼 ${escapeHtml(appointment.id.slice(-4))}</span>${rescheduleAction}${cancelAction}</article>`;
      })
      .join('')
  );
}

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
    return (await confirmDialog(text, options)) && stillCurrent();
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

function cancellationContactFallback() {
  const social = CLINIC.socialLinks
    .map(
      ({ label, href }) =>
        `<a class="button button-tertiary" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`
    )
    .join('');
  return `<div class="booking-cancel-contact"><strong>預約當日 10:00 後如需取消或更改，建議直接來電診所。</strong><a class="button button-primary booking-phone-fallback" href="${escapeHtml(CLINIC.phoneHref)}">立即撥打 ${escapeHtml(CLINIC.phoneDisplay)}</a><span>其他聯絡方式：</span><div class="booking-social-fallback" aria-label="其他聯絡方式">${social}</div><p class="booking-contact-disclaimer">社群訊息不保證即時回覆；急件請直接來電。以上連結會開啟外部網站，且不會自動取消預約。</p></div>`;
}

function openBookingManagement(trigger) {
  if (bookingSubmissionPending) return;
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
  bookingManagementReturnFocus?.focus({ preventScroll: true });
  bookingManagementReturnFocus = undefined;
});

elements['booking-lookup-form'].addEventListener('submit', async (event) => {
  event.preventDefault();
  if (bookingSubmissionPending) return;
  const verification = lookupVerification();
  // 新一次身份查詢不得留下前一次的卡片與授權，即使表單在本地驗證失敗。
  resetManagedContext();
  const context = capturePatientContext();
  if (apiMode) {
    client.clearPatientContext?.();
    verifiedReturnBooking = false;
    if (selectedBookingType === 'follow_up') {
      selectedBookingType = 'initial';
      selectedSlotId = undefined;
      if (bookingResultPanel.hidden)
        showStep(1, { focusHeading: false, scroll: false });
    }
    if (state !== undefined) renderAll();
  }
  if (verification.birthDate === '' || verification.phone.trim() === '') {
    elements['booking-lookup-status'].hidden = false;
    elements['booking-lookup-status'].dataset.state = 'error';
    elements['booking-lookup-status'].textContent = PATIENT_LOOKUP_ERROR;
    return;
  }
  const control = elements['booking-lookup-form'].querySelector(
    'button[type="submit"]'
  );
  await runUiAction({
    control,
    pendingLabel: '查詢中…',
    pendingMessage: '正在查詢預約。',
    anchorId: 'booking-lookup-status',
    context,
    action: async () => {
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
            return detail;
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
      return result;
    },
    onSuccess: async (result) => {
      if (result?.outcome === 'schedule') {
        verifiedReturnBooking = true;
        selectedBookingType = 'follow_up';
        selectedSlotId = undefined;
        activeSlotDate = undefined;
        activeSlotMonth = undefined;
        if (selectedServiceId === undefined && PATIENT_SERVICES.length === 1) {
          selectedServiceId = PATIENT_SERVICES[0].id;
        }
        if (
          state === undefined &&
          (await requestPatientState()) === undefined
        ) {
          if (!currentPatientContext(context)) return;
          bookingManagementReturnFocus = undefined;
          elements['booking-management-dialog'].close();
          showStep(1);
          return;
        }
        if (!currentPatientContext(context) || !verifiedReturnBooking) return;
        renderAll();
        bookingManagementReturnFocus = undefined;
        elements['booking-management-dialog'].close();
        showStep(selectedServiceId === undefined ? 1 : 2);
        message(
          '已確認回診身分，請選擇時段。不必再填寫姓名或電話。',
          'success'
        );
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
    failureMessage: () => PATIENT_LOOKUP_ERROR
  });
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
  const description = `${formatFullDate(appointment.startsAt)} ${formatTime(appointment.startsAt)}，${BOOKING_KIND_LABELS[appointment.bookingKind] ?? ''}，${appointment.itemLabel}`;
  if (
    !(await confirmManagedAction(
      context,
      button,
      `確定取消 ${description}？取消後時段會立即釋出。`,
      {
        confirmLabel: '確認取消',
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
        elements['booking-complete-mark'].textContent = '✓';
        elements['booking-complete-eyebrow'].textContent = 'BOOKING CANCELLED';
        elements['booking-complete-heading'].textContent = '預約已取消';
        elements['booking-complete-description'].textContent =
          '取消已完成，原時段已釋出。';
        elements['booking-complete-reminder'].hidden = true;
        setCalendarExports(undefined, context);
        elements['booking-result'].innerHTML = assertRenderable(
          `<strong>預約末碼：${escapeHtml(completedAppointmentId.slice(-4))}</strong><span>狀態：已取消</span>`
        );
      }
      renderSlots();
      message('預約已取消，原時段已釋出。', 'success', 'booking-lookup-status');
    },
    failureMessage: (error) =>
      error.message.includes('已取消')
        ? '這筆預約已取消。'
        : '此預約無法線上取消，請來電 02-2577-1314。'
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
  const description = targetOption?.textContent ?? '';
  const context = capturePatientContext(apiMode);
  const body = JSON.stringify({
    ...(lastLookupVerification ?? {}),
    targetSlotId
  });
  if (
    !(await confirmManagedAction(
      context,
      button,
      `確定改期為 ${description}？原時段會立即釋出。`,
      {
        confirmLabel: '確認改期'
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
        // 結果畫面的兩個匯出（.ics 下載、Google 日曆網址）都讀
        // completedAppointment；它不跟著新時間更新，改期後加入行事曆的仍是舊時間。
        const startsAt = isContractBooking(result)
          ? result.startsAt
          : result.appointment.startsAt;
        completedAppointment = { ...completedAppointment, startsAt };
        await setCalendarExports(completedAppointment, context);
        if (!currentPatientContext(context)) return;
        elements['booking-complete-mark'].textContent = '✓';
        elements['booking-complete-eyebrow'].textContent = 'BOOKING UPDATED';
        elements['booking-complete-heading'].textContent = '預約已改期';
        elements['booking-complete-description'].textContent =
          '改期已完成，請以新時段為準。';
        elements['booking-result'].innerHTML = assertRenderable(
          `<strong>預約末碼：${escapeHtml(completedAppointmentId.slice(-4))}</strong><span>${escapeHtml(formatFullDate(startsAt))} ${escapeHtml(formatTime(startsAt))} · 狀態：已改期</span>`
        );
      }
      renderSlots();
      message('預約已改期，原時段已釋出。', 'success', 'booking-lookup-status');
    },
    failureMessage: (error) =>
      error.message.includes('已取消')
        ? '這筆預約已取消。'
        : error.message.includes('1 個月')
          ? error.message
          : '此預約無法線上改期，請來電 02-2577-1314。'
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

const environmentBadge = document.querySelector('.environment-badge');
if (apiMode) {
  environmentBadge.lastChild.textContent = 'INTERNAL TEST';
  elements['patient-env-boundary'].textContent = '內部測試路由 · 非正式上線';
  elements['patient-preview-warning'].textContent = API_STORAGE_NOTICE.warning;
  elements['synthetic-confirmation-text'].textContent =
    API_STORAGE_NOTICE.confirmation;
  elements['booking-lookup-guidance'].textContent =
    '回診查詢請輸入預約時留的電話與生日（月、日）；查無結果時不會指出是哪一項不相符。若一般初診無法在此查詢、取消或改期，請直接來電診所。';
} else if (isOnline) {
  environmentBadge.lastChild.textContent = 'ONLINE PREVIEW';
  elements['patient-env-boundary'].textContent =
    '公開網址持有人可存取 · 資料只保存在本機瀏覽器';
}

// 載入前先留版面，避免資料到達時跳動（CLS）。
renderServices();
renderBookingTypeButtons();
// 標籤是常數，只畫一次：重畫會清掉使用者已經勾好的選擇。
renderPatientTags();
renderPatientContactLinks();

// 初始載入不搶焦點；失敗時也要讓狀態與重試按鈕留在可見的第一步。
showStep(1, { focusHeading: false, scroll: false });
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
    // 測試閱讀確認需覆寫載入成功訊息。
    applyNoticeReadFromUrl();
  }
} catch (error) {
  elements['booking-fallback'].hidden = false;
  message(
    error instanceof Error ? error.message : '無法載入預約資料。',
    'error'
  );
}
