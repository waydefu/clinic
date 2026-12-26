import { CLINIC } from './constants.js';

/**
 * 讓患者把自己的預約帶進自己的行事曆（只有 Google 日曆網址）。
 *
 * 這與階段 C 的 Google Calendar 投影是兩件事：那一邊寫的是「診所的」日曆、
 * 需要 OAuth 與 worker；這裡只是把畫面上已經有的資訊換一種格式交給患者，
 * 沒有後端、沒有憑證、沒有外部請求。
 *
 * 內容刻意最小化：很多人的行事曆是與家人共用的，因此只放診所名稱、掛號別、
 * 時間、地址，以及每位客人都一樣的帶健保卡與來電說明（COMPLETE-PAGE-2026-12-26）；
 * 不放姓名、電話、看診項目、預約編號或備註。
 */

/** iCalendar 的 UTC 時間格式：20300102T040000Z */
function stamp(value) {
  return new Date(value)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
}

export function buildSummary(appointment) {
  return `${CLINIC.name} ${appointment.kindLabel}`;
}

/**
 * Google 日曆的預填網址。
 *
 * 患者端的事件只標記「開始時間」，不佔用區間（2026-07-22 專案負責人指定）：
 * `dates` 是必填且必須成對，因此起訖都給同一個時間點，Google 會建立零長度事件。
 * 這條路徑沒有顏色與提醒參數可帶，提醒時間照客人自己日曆的預設值。
 */
export function buildGoogleCalendarUrl(appointment) {
  const at = stamp(appointment.startsAt);
  const parameters = new URLSearchParams({
    action: 'TEMPLATE',
    text: buildSummary(appointment),
    dates: `${at}/${at}`,
    location: CLINIC.address,
    details: `看診請攜帶健保卡；未攜帶者本次看診須全額自費。要更改或取消，請來電 ${CLINIC.phoneDisplay}。`
  });
  return `https://calendar.google.com/calendar/render?${parameters.toString()}`;
}

/** 手機沒有 Google 日曆 App 時，Chrome 會導到這個網址（見 patient-app.js）。 */
export const CALENDAR_APP_MISSING_HASH = 'calendar-app-missing';

// App 內建瀏覽器遇到 intent 可能整頁跳錯、弄丟完成頁，所以維持 https 連結。
const IN_APP_BROWSER = /; wv\)|Line\/|FBAN|FBAV|Instagram/;

/**
 * 「加入 Google 日曆」按鈕該連去哪裡：`{ href, target }` 可直接指定給 <a>。
 *
 * Android 一般瀏覽器：用 intent 在同一分頁開 App；沒有 App 時 Chrome 會導到
 * browser_fallback_url（本頁加 #calendar-app-missing），不去 Play 商店也不開網頁版
 * （DEMO-FOLLOWUP-2026-12-15）。fallback 只有本頁網址，不帶任何個資。
 * 其他情況（iPhone、電腦、Android 內建瀏覽器）維持 https 連結、另開分頁。
 */
export function googleCalendarTarget(
  appointment,
  { userAgent = navigator.userAgent, pageUrl = location.href } = {}
) {
  const href = buildGoogleCalendarUrl(appointment);
  if (!/Android/.test(userAgent) || IN_APP_BROWSER.test(userAgent))
    return { href, target: '_blank' };
  const fallback = new URL(pageUrl);
  fallback.hash = CALENDAR_APP_MISSING_HASH;
  return {
    href: `intent://${href.slice('https://'.length)}#Intent;scheme=https;package=com.google.android.calendar;S.browser_fallback_url=${encodeURIComponent(fallback.href)};end`,
    target: '_self'
  };
}
