// 查詢對話框裡的卡片內容：預約卡與回診邀請卡。只有查詢或建立預約之後才用到，
// 由 patient-app.js 延後載入，不進首屏閉包。這裡只組字串，不碰畫面與狀態。
import {
  APPOINTMENT_STATUS_LABELS,
  BOOKING_KIND_LABELS,
  CLINIC
} from './constants.js';
import {
  patientCancellationEligibility,
  patientRescheduleTargets
} from './patient-booking-management.js';
import { escapeHtml, formatFullDate } from './ui-format.js';

// 給客人看的說法：不用工作臺的短字，也不說「取消待確認」，對客人而言是診所在處理。
const PATIENT_STATUS_LABELS = {
  ...APPOINTMENT_STATUS_LABELS,
  confirmed: '預約成立',
  cancellation_requested: '取消處理中',
  follow_up_required: '待安排回診',
  completed: '已完成到診',
  no_show: '未到'
};
const statusLabel = (status) => PATIENT_STATUS_LABELS[status] ?? status;

// 姓名由伺服器遮罩；舊版 API 沒給就不寫姓名。日期是台北日期，例如「12月20日」。
export function returnInviteHtml({ maskedName = '已確認身分', followUpDueAt }) {
  const text =
    followUpDueAt === undefined
      ? `${maskedName}，醫師請您回診，請選一個時段預約。`
      : `${maskedName}，醫師建議 ${formatFullDate(followUpDueAt)
          .split(' ')[0]
          .replace(/^\d+年/, '')}前回診。`;
  return `<article class="booking-lookup-card"><strong>${escapeHtml(text)}</strong><button class="button button-primary" type="button" data-return-book>預約回診時段</button></article>`;
}

// state 未給（資料還沒載入）時不列改期時段；canManage 為 false 表示沒有可用的線上身分。
// `when` 是和第三步、完成頁同一種寫法的日期時間（已轉義的 HTML），`shortWhen` 是一行的文字。
export function managedCardHtml(
  appointment,
  { code, when, shortWhen, state, canManage, busy, picking = false, nowMs }
) {
  const id = escapeHtml(appointment.id);
  const eligibility = patientCancellationEligibility(appointment, nowMs);
  const pending = busy ? 'disabled' : '';
  const cancelAction =
    eligibility.allowed && !canManage
      ? `<p>目前沒有可用的線上身分確認，取消或改期請<a href="${escapeHtml(CLINIC.phoneHref)}">來電診所 ${escapeHtml(CLINIC.phoneDisplay)}</a>。</p>`
      : eligibility.allowed
        ? `<button class="button button-secondary booking-cancel" type="button" data-managed-cancel="${id}" ${pending}>取消這筆預約</button>`
        : ['phone_required', 'time_unavailable'].includes(eligibility.code)
          ? '<div class="booking-cancel-contact" data-contact-fallback></div>'
          : '';
  const targets =
    eligibility.allowed && canManage && state !== undefined
      ? patientRescheduleTargets(state, appointment, nowMs)
      : [];
  // 選新時段用第二步同一套月曆（patient-managed-actions.js 畫進去）；挑選時先收起取消鍵，
  // 免得按錯。送出中不能再挑，只留停用的按鈕。
  const choosing = picking && !busy && targets.length > 0;
  const toggle = (label) =>
    `<button class="button button-secondary" type="button" data-managed-reschedule="${id}" aria-expanded="${choosing}" ${pending}>${label}</button>`;
  // 挑選時整張卡只留一行原本的時間，時段才在畫面裡。
  if (choosing)
    return `<article class="booking-lookup-card"><div class="booking-lookup-reschedule" data-managed-reschedule-slot="${id}"><h3 tabindex="-1">改到什麼時候？</h3><p>${escapeHtml(appointment.maskedName ?? '')} 原本：${escapeHtml(shortWhen)}</p><div class="patient-slot-months" role="tablist" aria-label="可以改的月份"></div><div class="patient-slot-dates" role="tablist" aria-label="可以改的日期"></div><p class="slot-day"></p><div class="patient-slot-list"></div>${toggle('返回')}</div></article>`;
  const rescheduleAction =
    targets.length > 0
      ? toggle('改期')
      : // 先說清楚，免得想改期的人先取消而失去名額。時段讀取失敗時清單是空的，
        // 不能說「沒有時段」；真的額滿時清單裡仍有已占用的時段。
        eligibility.allowed && canManage && state?.slots.length > 0
        ? `<p>目前沒有其他可改的時段。想改期請先不要取消，<a href="${escapeHtml(CLINIC.phoneHref)}">來電診所 ${escapeHtml(CLINIC.phoneDisplay)}</a>。</p>`
        : '';
  const who = appointment.maskedName
    ? `<span>${escapeHtml(appointment.maskedName)}</span>`
    : '';
  const kindItem = [
    BOOKING_KIND_LABELS[appointment.bookingKind],
    appointment.itemLabel
  ]
    .filter(Boolean)
    .join(' · ');
  return `<article class="booking-lookup-card"><div class="booking-lookup-card-heading">${who}<span class="status-chip status-${escapeHtml(appointment.status)}">${escapeHtml(statusLabel(appointment.status))}</span></div><div class="booking-context"><strong>${when}</strong><span class="keep-phrase">${escapeHtml(kindItem)}</span> <span class="code keep-phrase">${escapeHtml(code)}</span></div>${rescheduleAction}${cancelAction}</article>`;
}
