import { TIME_ZONE } from './constants.js';
export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}
/**
 * 整組換行（word-break: keep-all）的句子可以在哪裡換行：標點後面、括號前後、年份和日期之間。
 * WebKit 的 keep-all 在這些地方都不換，整句放不下就從「（四）」「12月31日」中間切開。`html` 已經跳脫過。
 */
export const phraseBreaks = (html) =>
  html.replace(
    /年(?=\d)|[，、；：。]|）(?=[^\s，、；：。）<])|過了時間(?=還沒)|(?=（)/g,
    '$&<wbr>'
  );
// 一句話裡不拆開的小段：年、月日、星期、時間、「30 分」這種數字和單位，以及引號裡的名稱。
const WHOLE =
  /(\d{4}年|\d{1,2}月\d{1,2}日|週[一二三四五六日]|（.）|\d{1,2}:\d{2}|\d+ (?:分鐘|小時|個月|[分位筆項天])|「[^「」]{1,16}」)/;
/**
 * 訊息那一類的句子照一般中文換行，只有上面那幾種小段整個一起換到下一行。引號裡的名稱放大後
 * 可能比整行還寬，所以是 phrase（放不下才在裡面斷），不是 nowrap。兩個小段連在一起時中間沒有
 * 可以換行的地方，補一個 <wbr>。
 */
const phraseParts = (text) =>
  String(text ?? '')
    .split(WHOLE)
    .map((part, index, all) => ({
      part,
      kind:
        index % 2 === 1
          ? part[0] === '「'
            ? 'phrase'
            : 'nowrap'
          : part === '' && index > 0 && index < all.length - 1
            ? 'wbr'
            : ''
    }));
export const phraseHtml = (text) =>
  phraseParts(text)
    .map(({ part, kind }) =>
      kind === 'wbr'
        ? '<wbr>'
        : kind === ''
          ? escapeHtml(part)
          : `<span class="${kind}">${escapeHtml(part)}</span>`
    )
    .join('');
/** 同上，直接放進節點；文字照原樣，不經過 HTML。 */
export const appendPhrases = (node, text, create = document) =>
  node.append(
    ...phraseParts(text).flatMap(({ part, kind }) =>
      kind === ''
        ? part || []
        : kind === 'wbr'
          ? create.createElement('wbr')
          : Object.assign(create.createElement('span'), {
              className: kind,
              textContent: part
            })
    )
  );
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
  return `<div class="empty-state"><span class="empty-state-icon" aria-hidden="true">${mark}</span><div><strong>${escapeHtml(title)}</strong><p>${phraseHtml(description)}</p></div></div>`;
}
