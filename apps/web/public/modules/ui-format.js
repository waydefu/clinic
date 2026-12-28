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
 * 一整塊換到下一行的短詞（`.phrase`），放大到比整行還寬才在裡面斷。它是一般的行內文字：做成
 * inline-block，或在兩塊中間放 <wbr>，Chrome 算報讀名稱時都會多一個空格（「12月31日 （四）」）。
 * 所以裡面本來會斷開的地方（空格、括號、冒號、「–」兩邊）各用一小段 nowrap 黏住；塊和塊之間能
 * 斷開，靠 `.phrase` 和 `.cut` 後面那個不會唸出來的換行點（workbench.css）。`html` 已經跳脫過。
 */
const LETTER = '(?:&[^;\\s]+;|\\d+|[^<>&\\s])';
const GAP = '[ –—／/·:：（）「」『』，、；。？]';
const GLUED = new RegExp(
  `((?:${LETTER})?(?:${GAP}+${LETTER})+${GAP}*|${LETTER}${GAP}+)`,
  'g'
);
const glued = (html) =>
  html
    .split(/(<[^>]*>)/)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part.replace(GLUED, '<span class="nowrap">$1</span>')
    )
    .join('');
/**
 * 短詞整組換行的句子：在標點後面、括號前後、時間後面、年份和日期之間切成一塊一塊，每一塊是一個
 * `.phrase`，放不下就整塊到下一行。`html` 已經跳脫過；標籤不從中間切開，裡面寫好的 <wbr> 也算
 * 一個切點。
 */
/** 一塊放不下就整塊換行的短詞；`html` 已經跳脫過。 */
export const phrase = (html) => `<span class="phrase">${glued(html)}</span>`;
const CUT = '\u0000';
export const phraseBreaks = (html) => {
  const pieces = [];
  let piece = '';
  for (const part of html
    .replace(
      /<wbr>|年(?=\d)|[，、；：。]|）(?=[^\s，、；：。？）<])|過了時間(?=還沒)|(?=（)|:\d\d (?=[^\s\d])/g,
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
          (text) => `${phrase(text.trimEnd())}${text.endsWith(' ') ? ' ' : ''}`
        )
        .join('');
};
// 日期連著星期（後面可能還有時間）、「12/31 14:00」、「更新於 14:05」：一塊，放大到放不下才從
// 小段之間換行。前後的括號與標點放在同一塊，才不會自己留在行尾或掉到行首；中間的空格換成不斷行
// 的空格。
const DAY = String.raw`\d{1,2}月\d{1,2}日`;
const TIME = String.raw`\d{1,2}:\d{2}`;
const MARK = '[，。、；：）]*';
const BEFORE_TIME = String.raw`\d{1,2}/\d{1,2}|更新於`;
const WHEN = `（?(?:${DAY}（.）(?:${TIME})?|(?:${BEFORE_TIME}) ${TIME})${MARK}`;
const WHEN_ONLY = new RegExp(`^${WHEN}$`);
const WHEN_PARTS = new RegExp(
  `(（?(?:${DAY}|${BEFORE_TIME})|（.）${MARK}|${TIME}${MARK})`,
  'g'
);
// 訊息裡最常見的詞。瀏覽器不會斷中文的詞，沒寫在這裡的還是可能從中間斷。
const WORDS =
  '患者|客人|預約|時段|回診|看診|(?:還沒)?到診|爽約|完成|取消|登錄|不能|日曆|主管|維護者|更新|標記|指示|處理|發布|關閉|改期';
// 一句話裡不拆開的小段：年、日期、星期、時間、「30 分」這種數字和單位、常見的詞，以及引號裡
// 的名稱。
const WHOLE = new RegExp(
  String.raw`(\d{4}年|${WHEN}|${DAY}|週[一二三四五六日]|（.）|${TIME}|\d+ (?:分鐘|小時|個月|個字|[分位筆項天字])|${WORDS}|「[^「」]{1,16}」${MARK})`
);
/**
 * 訊息那一類的句子照一般中文換行，只有上面那幾種小段整個一起換到下一行。引號裡的名稱放大後
 * 可能比整行還寬，所以是 phrase（放不下才在裡面斷），不是 nowrap；後面的標點放在同一塊，才不會
 * 自己掉到行首。兩個小段連在一起時中間沒有可以換行的地方，補一個 `.cut`。
 */
const CLASSES = { when: 'phrase' };
const phraseParts = (text) =>
  String(text ?? '')
    .split(WHOLE)
    .map((part, index, all) => ({
      part: WHEN_ONLY.test(part) ? part.replace(' ', '\u00a0') : part,
      kind:
        index % 2 === 1
          ? part[0] === '「'
            ? 'phrase'
            : WHEN_ONLY.test(part)
              ? 'when'
              : 'nowrap'
          : part === '' && index > 0 && index < all.length - 1
            ? 'cut'
            : ''
    }));
/**
 * WHEN 的那一塊切成小段，`make(樣式, 字)` 做出每一段。兩段緊貼著時中間放一個 `.glue`：平常不從
 * 那裡換行，整塊放不下才會（WebKit 在兩個 nowrap 之間不肯斷）。
 */
const whenPieces = (text, make) =>
  text
    .split(WHEN_PARTS)
    .map((words, index, all) =>
      index % 2
        ? make('nowrap', words)
        : words || (index % (all.length - 1) ? make('glue', '') : '')
    )
    .filter(Boolean);
export const phraseHtml = (text) =>
  phraseParts(text)
    .map(({ part, kind }) => {
      const words = escapeHtml(part);
      if (kind === 'phrase') return phrase(words);
      if (kind === '') return words;
      const inside =
        kind === 'when'
          ? whenPieces(
              words,
              (name, piece) => `<span class="${name}">${piece}</span>`
            ).join('')
          : words;
      return `<span class="${CLASSES[kind] ?? kind}">${inside}</span>`;
    })
    .join('');
/** 同上，直接放進節點；文字照原樣，不經過 HTML。 */
export const appendPhrases = (node, text, create = document) => {
  const span = (className, ...inside) => {
    const made = create.createElement('span');
    made.className = className;
    made.append(...inside);
    return made;
  };
  node.append(
    ...phraseParts(text).flatMap(({ part, kind }) =>
      kind === ''
        ? part || []
        : span(
            CLASSES[kind] ?? kind,
            ...(kind === 'when'
              ? whenPieces(part, span)
              : (kind === 'phrase' ? part.split(GLUED) : [part])
                  .map((words, index) =>
                    index % 2 ? span('nowrap', words) : words
                  )
                  .filter((words) => words !== ''))
          )
    )
  );
};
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
