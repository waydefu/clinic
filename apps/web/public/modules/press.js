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

function release() {
  window.clearTimeout(timer);
  held = undefined;
  const tasks = [...waiting];
  waiting.clear();
  for (const task of tasks) task();
}
const releaseIn = (ms) => {
  window.clearTimeout(timer);
  timer = window.setTimeout(release, ms);
};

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
