// 聯絡方式的圖示與連結。只有第 3 步與取消窗口截止後才會顯示，所以由
// patient-app.js 在需要時才動態載入，不佔預約頁的初始傳輸量。
import { CLINIC } from './constants.js';
import { escapeHtml } from './ui-format.js';

const patientContactIcons = Object.freeze({
  電話: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 3h3l1.5 4-2 1.5a15 15 0 0 0 6 6l1.5-2 4 1.5v3a4 4 0 0 1-4 4C9.3 20.2 3.8 14.7 3 7a4 4 0 0 1 4-4Z"/></svg>',
  LINE: '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M9.8 2.6H14.2A7.8 7.8 0 0 1 22 10.4A7.8 7.8 0 0 1 14.2 18.2H13.6L8.2 21.8L10.4 18.2H9.8A7.8 7.8 0 0 1 2 10.4A7.8 7.8 0 0 1 9.8 2.6zM5.2 12.9L8.1 12.9L8.1 11.8L6.4 11.8L6.4 7.7L5.2 7.7zM9.3 12.9L10.5 12.9L10.5 7.7L9.3 7.7zM12.8 12.9L12.8 10.1L13.7 12.9L14.9 12.9L14.9 7.7L13.8 7.7L13.8 10.5L12.9 7.7L11.7 7.7L11.7 12.9zM16.1 12.9L18.8 12.9L18.8 11.8L17.3 11.8L17.3 10.8L18.4 10.8L18.4 9.8L17.3 9.8L17.3 8.8L18.8 8.8L18.8 7.7L16.1 7.7z"/></svg>',
  Instagram:
    '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M8.2 2H15.8A6.2 6.2 0 0 1 22 8.2V15.8A6.2 6.2 0 0 1 15.8 22H8.2A6.2 6.2 0 0 1 2 15.8V8.2A6.2 6.2 0 0 1 8.2 2zM8.3 4A4.3 4.3 0 0 0 4 8.3V15.7A4.3 4.3 0 0 0 8.3 20H15.7A4.3 4.3 0 0 0 20 15.7V8.3A4.3 4.3 0 0 0 15.7 4zM6.9 12A5.1 5.1 0 1 1 17.1 12A5.1 5.1 0 1 1 6.9 12zM8.9 12A3.1 3.1 0 1 0 15.1 12A3.1 3.1 0 1 0 8.9 12zM16.2 6.5A1.3 1.3 0 1 1 18.8 6.5A1.3 1.3 0 1 1 16.2 6.5z"/></svg>',
  Messenger:
    '<svg viewBox="0 0 502 502" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M251,1C110.17,1,1,104.16,1,243.5c0,72.89,29.87,135.86,78.51,179.37,4.09,3.65,6.55,8.78,6.72,14.25l1.36,44.48c.43,14.18,15.09,23.41,28.06,17.68l49.62-21.91c4.21-1.85,8.92-2.2,13.35-.97,22.81,6.27,47.07,9.61,72.37,9.61,140.83,0,250-103.16,250-242.5S391.83,1,251,1ZM405.92,178.79l-87.04,134.52c-4.42,6.83-13.53,8.78-20.36,4.36l-80.63-52.17c-3.12-2.02-7.16-1.96-10.22.15l-90.88,62.68c-13.26,9.14-29.47-6.59-20.72-20.11l87.05-134.52c4.42-6.83,13.53-8.78,20.35-4.36l80.65,52.18c3.12,2.02,7.16,1.96,10.22-.15l90.86-62.67c13.26-9.15,29.47,6.59,20.72,20.11Z"/></svg>',
  Facebook:
    '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M10.4 22.38A10.5 10.5 0 1 1 13.8 22.34V13.7H16.6V11.1H13.8V9.4C13.8 8.3 14.5 7.7 15.7 7.7H17.3V5.6H15.8C13.2 5.6 10.4 7.2 10.4 9.7V11.1H8V13.7H10.4z"/></svg>'
});

// 社群圖示的圓底是各平台的官方色（2026-10-25，負責人：「預約頁社群圖補上顏色」），
// 由 clinic-booking.css 依 `patient-contact-link--<平台>` 畫在 svg 本身；Instagram 的
// 官方漸層不能當 SVG 填色，所以圓底一律交給 CSS，svg 裡不再畫圓。
// 四個社群字形與官網（clinic-content.js 的 ICONS）同一份路徑（2026-12-06，F-W12-17，
// 負責人：「拿後面未交付官網的來」）；Messenger 是官方圖示包原樣，座標系 0 0 502 502。
const SOCIAL_KEYS = Object.freeze({
  LINE: 'line',
  Instagram: 'instagram',
  Messenger: 'messenger',
  Facebook: 'facebook'
});

function patientContactIcon(label, { round = false } = {}) {
  const icon = patientContactIcons[label] ?? '';
  if (!round) return icon;
  // 字形占圓底一半：視框四邊各外擴半個邊長。
  return icon.replace(
    /viewBox="0 0 (\d+) \1" width="20" height="20"/,
    (_, size) =>
      `viewBox="${-size / 2} ${-size / 2} ${size * 2} ${size * 2}" width="48" height="48"`
  );
}

function socialIconLinks() {
  return CLINIC.socialLinks
    .map(
      ({ label, href }) =>
        `<a class="brand patient-contact-link patient-contact-link--${SOCIAL_KEYS[label] ?? 'other'}" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${patientContactIcon(label, { round: true })}</a>`
    )
    .join('');
}

export function contactOptionsHtml() {
  return `<strong>需要其他協助？</strong><p>急事請直接來電；社群訊息可能無法即時回覆，也不會自動送出或更改預約。</p><a class="button button-secondary patient-contact-link patient-contact-phone" href="${escapeHtml(CLINIC.phoneHref)}">${patientContactIcon('電話')}&nbsp;<span>${escapeHtml(CLINIC.phoneDisplay)}</span></a><span>其他聯絡方式</span><div class="booking-social-fallback patient-contact-socials" data-contact-layout="icons" role="group" aria-label="其他聯絡方式">${socialIconLinks()}</div>`;
}

// 取消窗口截止後的聯絡區塊內容（外層容器由 patient-app.js 放在卡片裡）。
export function cancellationContactHtml() {
  return `<strong>預約當日 10:00 後如需取消或更改，建議直接來電診所。</strong><a class="button button-primary booking-phone-fallback" href="${escapeHtml(CLINIC.phoneHref)}">立即撥打&nbsp;<span class="phone">${escapeHtml(CLINIC.phoneDisplay)}</span></a><span>其他聯絡方式：</span><div class="booking-social-fallback patient-contact-socials" role="group" aria-label="其他聯絡方式">${socialIconLinks()}</div><p class="booking-contact-disclaimer">社群訊息不保證即時回覆；急件請直接來電。以上連結會開啟外部網站，且不會自動取消預約。</p>`;
}
