import { TIME_ZONE } from './constants.js';
export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}
export function formatFullDate(value) {
  return new Intl.DateTimeFormat('zh-TW', {
    dateStyle: 'full',
    timeZone: TIME_ZONE
  }).format(new Date(value));
}
const DAY_FORMAT = new Intl.DateTimeFormat('zh-TW', {
  timeZone: TIME_ZONE,
  month: 'numeric',
  day: 'numeric',
  weekday: 'short'
});
/** 「12月17日（四）」。 */
export function dayLabel(value) {
  const parts = Object.fromEntries(
    DAY_FORMAT.formatToParts(new Date(value)).map((part) => [
      part.type,
      part.value
    ])
  );
  return `${parts.month.replace('月', '')}月${parts.day.replace('日', '')}日（${parts.weekday.replace('週', '')}）`;
}
export function formatTime(value) {
  return new Intl.DateTimeFormat('zh-TW', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: TIME_ZONE
  }).format(new Date(value));
}
export function formatDateTime(value) {
  return new Intl.DateTimeFormat('zh-TW', {
    dateStyle: 'medium',
    timeStyle: 'short',
    hour12: false,
    timeZone: TIME_ZONE
  }).format(new Date(value));
}
// 時段清單依日期分組，日期只在群組標題出現一次；平鋪清單會讓每一格都重複
// 一次日期，掃視時很難分辨「同一天有哪些時間」。
export function groupSlotsByDate(slots) {
  const groups = new Map();
  for (const slot of slots) {
    const key = new Intl.DateTimeFormat('en-CA', {
      timeZone: TIME_ZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date(slot.startsAt));
    const group = groups.get(key) ?? {
      key,
      label: formatFullDate(slot.startsAt),
      slots: []
    };
    group.slots.push(slot);
    groups.set(key, group);
  }
  return [...groups.values()];
}

// 患者頁的圖示來自 patient.html 內嵌的 SVG sprite（不多一個請求）；工作臺沒有 sprite，
// 傳入自己的 icon() SVG 當 mark。
export const spriteIcon = (id) =>
  `<svg class="icon" width="1em" height="1em" aria-hidden="true"><use href="#${id}"/></svg>`;

export function emptyState(title, description, mark = spriteIcon('cal')) {
  return `<div class="empty-state"><span class="empty-state-icon" aria-hidden="true">${mark}</span><div><strong>${escapeHtml(title)}</strong><p>${escapeHtml(description)}</p></div></div>`;
}
