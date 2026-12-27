// 捲動的共用入口：工作臺與患者頁的程式捲動都經過這裡（M：workbench-2/15、4-4）。
//
// - 減少動態時一律瞬間到位。JS 寫明的 behavior 會蓋過 CSS 的 scroll-behavior，
//   樣式表救不了，所以每個呼叫點都要經過這裡。
// - 黏在頂端的結果訊息（工作臺的 #status）會蓋住捲到的目標：WebKit（含 iPhone
//   Safari）的 focus() 不理會 scroll-padding-top（E2b 實測），scrollIntoView 也只在
//   部分版本套用，所以自己量、自己讓開，不靠 scroll-padding。
// - 只在被呼叫時讀 window：工作臺的單元測試在 Node 裡匯入 workspace-tabs.js。

const CLEARANCE = 8; // 聚焦框外擴 3px＋3px，再留 2px

export const scrollBehavior = () =>
  window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ? 'instant'
    : 'smooth';

/**
 * 讀動態時長 token，回傳毫秒。樣式表寫 1600ms，建置壓縮後會變成 1.6s，
 * 只取數字會少一千倍。
 * @param {string} name
 * @param {Element} [node]
 */
export const motionMs = (name, node = document.documentElement) => {
  const value = getComputedStyle(node).getPropertyValue(name).trim();
  return parseFloat(value) * (value.endsWith('ms') ? 1 : 1000);
};

/**
 * target 上緣被黏住的 cover 蓋住幾 px（含間距）；沒蓋住或不適用時 ≤ 0。
 * 量的時候按鈕可能已經換掉、cover 可能藏著（日曆審核蓋住工作臺時）：位置全是 0，
 * 拿來算會讓頁面自己往上捲 8px，所以兩邊都要有高度。=== 也排除 cover 裡面的東西。
 */
const coveredBy = (target, cover) =>
  cover?.offsetHeight &&
  target.offsetHeight &&
  cover.textContent.trim() &&
  target.closest('dialog') === null &&
  cover.compareDocumentPosition(target) === Node.DOCUMENT_POSITION_FOLLOWING &&
  getComputedStyle(cover).position === 'sticky'
    ? cover.getBoundingClientRect().bottom +
      CLEARANCE -
      target.getBoundingClientRect().top
    : 0;

/**
 * 捲到 target。先瞬間捲到位量出終點、讓開 cover，退回原位再依偏好捲過去：
 * 平滑捲動途中量不到終點，事後再補會多跳一次。同一個 task 裡來回不會畫出來。
 */
export function scrollToElement(
  target,
  block = 'start',
  cover,
  behavior = scrollBehavior()
) {
  if (target == null) return;
  const from = window.scrollY;
  target.scrollIntoView({ block, behavior: 'instant' });
  const top = window.scrollY - Math.max(0, coveredBy(target, cover));
  window.scrollTo({ top: from, behavior: 'instant' });
  window.scrollTo({ top, behavior });
}

/**
 * 聚焦後讓開 cover。瀏覽器自己的聚焦捲動在 focusin 之後才發生，等下一個 frame 再量。
 * 目標上緣還在視窗上方，表示是 focus({ preventScroll }) 加上 scrollToElement 正在
 * 平滑捲過去：不插手，到終點時 scrollToElement 已經讓開。
 */
export function clearCoverForFocus(target, cover) {
  window.requestAnimationFrame(() => {
    const overlap = coveredBy(target, cover);
    if (overlap > 0 && target.getBoundingClientRect().top >= 0)
      window.scrollBy({ top: -overlap, behavior: 'instant' });
  });
}

/**
 * 聚焦後讓開黏在或固定在底部的條。樣式的 scroll-padding-bottom 已經預留位置，但 WebKit 的
 * 聚焦捲動不理會它。膠囊量整顆，不量裡面那個看不見的 input。
 * @param {HTMLElement} target
 * @param {HTMLElement | null | undefined} dock
 */
export function clearDockForFocus(target, dock) {
  if (
    dock == null ||
    dock.contains(target) ||
    !['sticky', 'fixed'].includes(getComputedStyle(dock).position)
  )
    return;
  window.requestAnimationFrame(() => {
    const overlap =
      (target.closest('label') ?? target).getBoundingClientRect().bottom +
      CLEARANCE -
      dock.getBoundingClientRect().top;
    if (target.offsetHeight && dock.offsetHeight && overlap > 0)
      window.scrollBy({ top: overlap, behavior: 'instant' });
  });
}

/**
 * 換掉一塊內容時先撐住它和整頁原本的高度，畫好才放掉；中途出錯也會放掉。Safari 換掉用自己寬度
 * 排版的內容（container-type）後，第一次排版會先當它是空的：頁面短了一下，捲在下面的人就被拉回
 * 上面。先讀一次高度，撐住才會在換掉之前生效；放掉之前再讀一次，新的內容才排好。整頁也要撐：
 * 撐住的那一塊，最後一個元素的外距算法會變，頁面照樣短一點。
 * @param {Element} node
 * @param {() => void} change
 */
export function holdHeight(node, change) {
  const box = /** @type {HTMLElement} */ (node);
  const page = box.ownerDocument?.documentElement;
  const was = [box.style.minHeight, page?.style.minHeight ?? ''];
  const tall = page?.scrollHeight;
  box.style.minHeight = `${box.offsetHeight}px`;
  if (page) page.style.minHeight = `${tall}px`;
  void box.scrollHeight;
  try {
    change();
  } finally {
    void box.scrollHeight;
    box.style.minHeight = was[0];
    if (page) page.style.minHeight = was[1];
  }
}

/**
 * 瀏覽器自己要不要補捲動。兩個都要寫：Chromium 看 html，Safari 只看 body，只寫 html 的話
 * Safari 照樣補。
 * @param {boolean} own
 */
export function browserKeepsPlace(own) {
  for (const { style } of [document.documentElement, document.body])
    if (own) style.removeProperty('overflow-anchor');
    else style.setProperty('overflow-anchor', 'none');
}

let handBack = 0;
/**
 * 改內容時，讓 `topOf()` 量的那個地方留在畫面上原來的位置：移動多少就捲多少。瀏覽器自己也會補
 * （捲動錨定），Safari 晚一拍才補，兩邊各補一次就捲過頭，按下去那一刻才拉回來、那一下落空。
 * 所以這裡補的時候先請瀏覽器別補，兩個畫面之後還給它。
 * @param {() => number} topOf
 * @param {() => void} change
 */
export function keepPlace(topOf, change) {
  browserKeepsPlace(false);
  const was = topOf();
  change();
  const top = topOf() - was;
  if (top) window.scrollBy({ top, behavior: 'instant' });
  cancelAnimationFrame(handBack);
  handBack = requestAnimationFrame(() => {
    handBack = requestAnimationFrame(() => browserKeepsPlace(true));
  });
}

/**
 * 捲出畫面上緣的東西（標題列、頂端的訊息）變高變矮時，正在看的地方留在原來的位置。`edge()`
 * 還看得到就不用補；頁面正在平滑捲動時不插手，免得捲到一半停住。
 */
export function createScrollKeeper() {
  let at = 0;
  let run = 0;
  window.addEventListener(
    'scroll',
    () => {
      run = performance.now() - at < 50 ? run + 1 : 0;
      at = performance.now();
    },
    { passive: true }
  );
  return (edge, change) => {
    const gliding = run > 2 && performance.now() - at < 50;
    if (edge() < 0 && !gliding) keepPlace(edge, change);
    else change();
  };
}
