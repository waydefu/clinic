// 按下到放開之間不重畫，也不讓版面移動：按鈕被換掉或跑到別處，那一下就落空，或按到別的
// 按鈕。背景更新、存好的結果、每分鐘的重畫都用 afterPress() 等手放開再換。

// 滑鼠一按就開系統選單的欄位：放開的事件會被選單吃掉，按著它們不算按著。
const PICKERS =
  'select, input:is([type="date"], [type="time"], [type="month"], [type="week"], [type="datetime-local"], [type="color"], [type="file"])';
// 手指放開後 click 晚一點才到；沒有 click（滑開了）就等這麼久。
const CLICK_MS = 350;
// 放開的事件整個不見時，最久停這麼久。
const LOST_MS = 5000;

let held; // 按著的是哪一根手指或滑鼠（pointerId）
let timer;
const waiting = new Set();

export const pressing = () => held !== undefined;

/** 沒有按著就馬上做；按著就等放開。同一個函式只排一次。 */
export function afterPress(task) {
  if (pressing()) waiting.add(task);
  else task();
}

export const released = () => new Promise(afterPress);

/**
 * 等伺服器或等檔案一律用這個包起來：等到之後（成功或失敗），正按著就再等放開，才輪到呼叫的
 * 人改畫面。前一次等過的不算，等的時候人可能又按下去了。放開之後到畫好之間不能再等別的。
 * @template T
 * @param {T | Promise<T>} waitingFor
 * @returns {Promise<T>}
 */
export async function whenFree(waitingFor) {
  try {
    return await waitingFor;
  } finally {
    await released();
  }
}

// 「減少動態」時 styles.css 已經把全站的過渡關掉，這一條不改變算出來的樣子。先留著：下面
// 「拿掉規則、再算一次」的順序是為 Safari 排的，要在 Safari 上反覆試過才能一起拿掉。
const STILL =
  '@media (prefers-reduced-motion: reduce) { *, ::before, ::after { transition: none !important; } }';

/**
 * 樣式檔一載到就會自己生效，畫面上的按鈕當場移走，不管後面的程式有沒有在等。工作臺登入後
 * 才載入的樣式檔，加進頁面之前都先交給這裡：載到先不生效，放開才打開（例外寫在
 * late-stylesheets.test.ts）。
 */
export function styleWhenFree(link) {
  link.media = 'not all';
  const open = () => {
    const { sheet } = link;
    const last = sheet.cssRules.length;
    sheet.insertRule(STILL, last);
    // 改 link.media 會讓 Safari 重新載一次；改樣式表自己的才是當場生效。
    sheet.media.mediaText = 'all';
    // 讀一次位置，原本就在頁面上的元素當場換好。不停掉過渡的話，頭幾格還是舊的樣子（字級
    // 這類會傳給裡面的，Safari 一層走完才換下一層），接著量位置的人會量錯。
    document.body.getBoundingClientRect();
    sheet.deleteRule(last);
    // 拿掉規則又算改過一次：Safari 還沒重新算就換掉頁面內容，整個分頁偶爾會當掉，所以再算一次。
    document.body.getBoundingClientRect();
  };
  link.addEventListener('load', () => afterPress(open), { once: true });
}

function release() {
  window.clearTimeout(timer);
  held = undefined;
  const tasks = [...waiting];
  waiting.clear();
  for (const task of tasks)
    try {
      task();
    } catch (error) {
      // 一個出錯不能連累後面的：等在那裡的人會永遠等不到。
      reportError(error);
    }
}
const releaseIn = (ms) => {
  window.clearTimeout(timer);
  timer = window.setTimeout(release, ms);
};

/** 清單重畫後怎麼認出同一顆按鈕：它的 data-* 寫成選擇器。`volatile` 是會變、不能拿來認的。 */
export const dataMarks = (node, volatile) =>
  [...(node?.attributes ?? [])]
    .filter(({ name }) => name.startsWith('data-') && !volatile.test(name))
    .map(({ name, value }) => `[${name}="${CSS.escape(value)}"]`)
    .join('');

if (typeof window !== 'undefined') {
  const on = (type, run) => document.addEventListener(type, run, true);
  on('pointerdown', ({ pointerId, pointerType, target }) => {
    const picker = pointerType === 'mouse' && target.closest?.(PICKERS);
    held = picker ? undefined : pointerId;
    releaseIn(picker ? 0 : LOST_MS);
  });
  on('pointerup', ({ pointerId, pointerType }) => {
    if (pointerId === held) releaseIn(pointerType === 'mouse' ? 0 : CLICK_MS);
  });
  // click 到了就等它處理完；右鍵選單、系統收走這一下，都不會再有 pointerup。
  for (const type of ['click', 'contextmenu', 'pointercancel'])
    on(type, () => pressing() && releaseIn(0));
  // 切到別的程式或別的視窗。
  window.addEventListener('blur', release);
}
