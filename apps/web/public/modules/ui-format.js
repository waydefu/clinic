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
 * 短詞整組換行的句子：在標點後面、括號前後、時間後面、年份和日期之間切成一塊一塊，每一塊是一個
 * `.phrase`（inline-block），放不下就整塊到下一行。以前只在這些地方放 <wbr>，但 WebKit 的 keep-all 會
 * 改從「（」「：」後面斷，變成「12月31日（／三）12:／30」。`html` 已經跳脫過；標籤不從中間切開，
 * 裡面寫好的 <wbr> 也算一個切點。
 */
const CUT = '\u0000';
export const phraseBreaks = (html) => {
  const pieces = [];
  let piece = '';
  for (const part of html
    .replace(
      /<wbr>|年(?=\d)|[，、；：。]|）(?=[^\s，、；：。）<])|過了時間(?=還沒)|(?=（)|:\d\d (?=[^\s\d])/g,
      (match) => (match === '<wbr>' ? CUT : `${match}${CUT}`)
    )
    .split(CUT)) {
    piece += part;
    // 還有沒關的標籤：和下一塊接在一起。
    if ((piece.match(/<\w/g) ?? []).length !== piece.split('</').length - 1)
      continue;
    if (piece !== '') pieces.push(piece);
    piece = '';
  }
  if (piece !== '') pieces.push(piece);
  return pieces.length < 2
    ? pieces.join('')
    : pieces
        .map(
          (text) =>
            `<span class="phrase">${text.trimEnd()}</span>${text.endsWith(' ') ? ' ' : ''}`
        )
        .join('');
};
// 一句話裡不拆開的小段：年、月日、星期、時間、「30 分」這種數字和單位，以及引號裡的名稱。
const WHOLE =
  /(\d{4}年|\d{1,2}月\d{1,2}日|週[一二三四五六日]|（.）|\d{1,2}:\d{2}|\d+ (?:分鐘|小時|個月|[分位筆項天])|「[^「」]{1,16}」[，。、；：）]?)/;
/**
 * 訊息那一類的句子照一般中文換行，只有上面那幾種小段整個一起換到下一行。引號裡的名稱放大後
 * 可能比整行還寬，所以是 phrase（放不下才在裡面斷），不是 nowrap；後面的標點放在同一塊，才不會
 * 自己掉到行首。兩個小段連在一起時中間沒有可以換行的地方，補一個 <wbr>。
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

/** 886 開頭的本國電話換成 0 開頭；只收純數字。 */
export const without886 = (digits) =>
  digits.startsWith('886') ? `0${digits.slice(3)}` : digits;

/**
 * 查詢回診送出前用：手機自動填入的 +886／886 本國手機換成 09 開頭的 10 碼，
 * 其他輸入原樣回傳（OWNER-ANSWERS-2026-12-27）。
 */
export function lookupPhone(value) {
  const typed = String(value ?? '');
  const bare = typed.replace(/[^\p{L}\p{N}]/gu, '');
  return /^8869\d{8}$/.test(bare) ? without886(bare) : typed;
}
