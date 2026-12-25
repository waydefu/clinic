import { summaryCounts } from './admin-view.js';
import {
  overdueAppointments,
  patientCancelledAppointments,
  patientRescheduledAppointments
} from './case-management.js';
import { noticeDialog } from './confirm-dialog.js';
import { TIME_ZONE } from './constants.js';
import { taipeiTodayDate } from './taipei-time.js';

// 每個台北日第一次登入工作臺時，顯示一次「今日提醒」（F-W12-06，業主要求）。
// 文字全部在 DAILY_NOTICE_COPY：業主要改措辭只改這個常數（2026-12-06 負責人定稿，
// 2026-12-23 改「未到」，見登記簿 NO-SHOW-SPLIT）。
// 0 筆的項目不列；都是 0 時只說沒有待處理事項。
export const DAILY_NOTICE_COPY = Object.freeze({
  title: (dateLabel) => `今日提醒（${dateLabel}）`,
  confirmLabel: '我知道了',
  items: Object.freeze([
    ['today', (n) => `今天有 ${n} 筆預約待處理`],
    ['overdue', (n) => `${n} 筆未到`],
    ['patientCancelled', (n) => `${n} 筆預約患者已自行取消`],
    ['patientRescheduled', (n) => `${n} 筆預約患者已自行改期`]
  ]),
  empty: '今天目前沒有待處理事項。',
  unread: '更早還沒處理完的這次沒有讀到，請按「重新整理資料」。',
  note: '開診前請先看一下今日預約與今日提醒。'
});

// 待辦項目一行一項，由提醒框畫成清單；沒有項目時說明文字改走段落。
export function dailyNoticeItems(counts, copy = DAILY_NOTICE_COPY) {
  return copy.items
    .filter(([key]) => counts[key] > 0)
    .map(([key, text]) => text(counts[key]));
}

export function dailyNoticeMessage(counts, copy = DAILY_NOTICE_COPY) {
  // 沒讀到時不能說沒有待處理事項。
  const lead = counts.unread
    ? copy.unread
    : dailyNoticeItems(counts, copy).length > 0
      ? undefined
      : copy.empty;
  return lead === undefined ? copy.note : `${lead}\n\n${copy.note}`;
}

// 「12月7日 星期一」：today 是台北日期字串 YYYY-MM-DD。日期與星期分開格式化再以空格
// 接起來：各版本 ICU 對兩者之間的空白不一致。放在這個延遲載入的模組而不是
// taipei-time.js：後者在預約頁的傳輸預算裡，只有工作臺用得到這個格式。
export function dailyNoticeDateLabel(today) {
  const date = new Date(`${today}T00:00:00+08:00`);
  const part = (options) =>
    new Intl.DateTimeFormat('zh-TW', {
      timeZone: TIME_ZONE,
      ...options
    }).format(date);
  return `${part({ month: 'long', day: 'numeric' })} ${part({ weekday: 'long' })}`;
}

// 以「帳號代號＋台北日期」為單位記一次；代號是不透明的，不含個人資料。
// 存取 localStorage 失敗（無痕模式等）時照樣提醒，只是這次載入內不重複（呼叫端守住）。
// 記的日期不早於今天就視為已看過（測試用遠未來日期預先封住）。
export function takeDailyNotice(accountId, today, storage) {
  const key = `beauessence_daily_notice:${accountId}`;
  try {
    // 預設值在 try 內才取：存取 globalThis.localStorage 本身就可能丟 SecurityError。
    const store = storage ?? globalThis.localStorage;
    const seen = store.getItem(key);
    if (seen !== null && seen >= today) return false;
    store.setItem(key, today);
  } catch {
    // 無法記錄就仍然顯示。
  }
  return true;
}

export async function showDailyNotice(state) {
  // 日曆審核頁（calendarPilot=1）蓋在工作臺上方，不在這裡跳提醒。
  if (new URLSearchParams(location.search).get('calendarPilot') === '1') return;
  if (state.session.authenticated !== true) return;
  const today = taipeiTodayDate();
  if (!takeDailyNotice(state.session.account.id, today)) return;
  const counts = {
    today: summaryCounts(state, today).pending,
    overdue: overdueAppointments(state).length,
    unread: state.appointmentsBacklog?.overdue === 'unread',
    patientCancelled: patientCancelledAppointments(state).length,
    patientRescheduled: patientRescheduledAppointments(state).length
  };
  await noticeDialog(dailyNoticeMessage(counts), {
    items: dailyNoticeItems(counts),
    title: DAILY_NOTICE_COPY.title(dailyNoticeDateLabel(today)),
    confirmLabel: DAILY_NOTICE_COPY.confirmLabel
  });
}
