// 聯絡方式的圖示與連結。只有第 3 步與取消窗口截止後才會顯示，所以由
// patient-app.js 在需要時才動態載入，不佔預約頁的初始傳輸量。
import { CLINIC } from './constants.js';
import { escapeHtml } from './ui-format.js';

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

function socialIconLinks() {
  return CLINIC.socialLinks
    .map(
      ({ label, href }) =>
        `<a class="brand patient-contact-link patient-contact-link--${SOCIAL_KEYS[label] ?? 'other'}" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${patientContactIcon(label, { round: true })}</a>`
    )
    .join('');
}

export function contactOptionsHtml() {
  return `<strong>需要其他協助？</strong><p>急事請直接來電；社群訊息可能無法即時回覆，也不會自動送出或更改預約。</p><a class="button button-primary patient-contact-link patient-contact-phone" href="${escapeHtml(CLINIC.phoneHref)}">${patientContactIcon('電話')}&nbsp;<span>${escapeHtml(CLINIC.phoneDisplay)}</span></a><span>其他聯絡方式</span><div class="booking-social-fallback patient-contact-socials" data-contact-layout="icons" role="group" aria-label="其他聯絡方式">${socialIconLinks()}</div>`;
}

// 取消窗口截止後的聯絡區塊內容（外層容器由 patient-app.js 放在卡片裡）。
export function cancellationContactHtml() {
  return `<strong>預約當日 10:00 後如需取消或更改，建議直接來電診所。</strong><a class="button button-primary booking-phone-fallback" href="${escapeHtml(CLINIC.phoneHref)}">立即撥打 ${escapeHtml(CLINIC.phoneDisplay)}</a><span>其他聯絡方式：</span><div class="booking-social-fallback patient-contact-socials" role="group" aria-label="其他聯絡方式">${socialIconLinks()}</div><p class="booking-contact-disclaimer">社群訊息不保證即時回覆；急件請直接來電。以上連結會開啟外部網站，且不會自動取消預約。</p>`;
}
