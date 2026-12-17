import { taipeiDate } from './taipei-time.js';

// 64rem 以下用清單、以上用時間軸；與 workbench-week.css 的規劃一致。
export const COMPACT_WEEK_QUERY = '(max-width: 64rem)';

/**
 * 本週頁的日期規則（哪一週、週一是哪天、標題怎麼寫）。畫面在 week-page.js，
 * 第一次打開本週頁才載入；這裡只留工作臺開機就要用的幾個小函式。
 */

// 以 UTC 正午為錨點做日期運算，避開時區與 DST（台北無 DST）。
export function addDays(dateText, amount) {
  const date = new Date(`${dateText}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

function weekdayIndex(dateText) {
  // getUTCDay：0=週日…6=週六。轉成週一起始的 0–6。
  const sunday0 = new Date(`${dateText}T12:00:00Z`).getUTCDay();
  return (sunday0 + 6) % 7;
}

/** 週一為週首：回傳包含 dateText 的那一週的週一日期。 */
export function weekStartOf(dateText) {
  return addDays(dateText, -weekdayIndex(dateText));
}

/**
 * 「本週預約」預設週：星期日（台北）顯示下一週；該日有 `extra_open`（加開時段）
 * 例外時維持當週。決策 PHASE1-AUDIT-GOVERNANCE-2026-12-07。
 */
export function currentWeekStart(state, todayDate) {
  const isSunday = weekdayIndex(todayDate) === 6;
  const extraOpen = state.schedule?.dateExceptions?.some(
    (entry) => entry.date === todayDate && entry.kind === 'extra_open'
  );
  return weekStartOf(
    isSunday && !extraOpen ? addDays(todayDate, 1) : todayDate
  );
}

/**
 * 週曆第一次顯示時停在哪一週。使用者已切換過的週（prior）原樣保留；伺服器模式
 * 一律從本週開始——最早一筆常是早已過去的預約（F-1201-13）。本機模式取最早
 * 一筆預約或時段所在的週，兩者都沒有才用現在。以台北日期算週。
 */
export function initialWeekStart(state, prior) {
  if (prior !== undefined) return prior;
  const earliest = state.online
    ? undefined
    : [...state.appointments, ...state.slots].sort((a, b) =>
        (a.startsAt ?? '').localeCompare(b.startsAt ?? '')
      )[0]?.startsAt;
  return earliest === undefined
    ? currentWeekStart(state, taipeiDate(new Date().toISOString()))
    : weekStartOf(taipeiDate(earliest));
}

const monthDay = (date) =>
  `${Number(date.slice(5, 7))}月${Number(date.slice(8))}日`;

/**
 * 標題旁的日期範圍：「12月14日到12月20日」。不在今年的日期才寫年，跨年的那一端
 * 一定寫年，免得翻到明年的一月分不清是哪一年。
 */
export function weekRangeText(weekStart, todayDate) {
  const end = addDays(weekStart, 6);
  const [from, to] = [weekStart, end];
  const first =
    from.slice(0, 4) === todayDate.slice(0, 4)
      ? monthDay(from)
      : `${from.slice(0, 4)}年${monthDay(from)}`;
  const last =
    to.slice(0, 4) === from.slice(0, 4)
      ? monthDay(to)
      : `${to.slice(0, 4)}年${monthDay(to)}`;
  return `${first}到${last}`;
}
