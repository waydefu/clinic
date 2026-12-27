// 捲動的共用入口：工作臺與患者頁的程式捲動都經過這裡（M：workbench-2/15、4-4）。
//
// - 減少動態時一律瞬間到位。JS 寫明的 behavior 會蓋過 CSS 的 scroll-behavior，
//   樣式表救不了，所以每個呼叫點都要經過這裡。
// - 黏在頂端的結果訊息（工作臺的 #status）會蓋住捲到的目標：WebKit（含 iPhone
//   Safari）的 focus() 不理會 scroll-padding-top（E2b 實測），scrollIntoView 也只在
//   部分版本套用，所以自己量、自己讓開，不靠 scroll-padding。
// - 同一時間只有一個程式能決定捲到哪裡。瞬間捲動會取消還在跑的平滑捲動，畫面就停在半路；
//   所以平滑捲動從呼叫那一刻就記下來（glide），途中要補位置的都改成換終點，不自己捲。
// - 只在被呼叫時讀 window：工作臺的單元測試在 Node 裡匯入 workspace-tabs.js。

const CLEARANCE = 8; // 聚焦框外擴 3px＋3px，再留 2px

/** @returns {ScrollBehavior} */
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
 * 黏住的 cover 會不會蓋住 target。量的時候按鈕可能已經換掉、cover 可能藏著（日曆審核蓋住
 * 工作臺時）：位置全是 0，拿來算會讓頁面自己往上捲 8px，所以兩邊都要有高度。=== 也排除
 * cover 裡面的東西。
 */
const covers = (cover, target) =>
  Boolean(cover?.offsetHeight) &&
  target.offsetHeight &&
  cover.textContent.trim() &&
  target.closest('dialog') === null &&
  cover.compareDocumentPosition(target) === Node.DOCUMENT_POSITION_FOLLOWING &&
  getComputedStyle(cover).position === 'sticky';

const px = (value) => parseFloat(value) || 0;
/** 停下來時要讓黏住的 cover 佔掉的高度；不會蓋住就是 0。 */
const room = (cover, target) =>
  covers(cover, target)
    ? px(getComputedStyle(cover).top) + cover.offsetHeight
    : 0;

/** target 上緣被 cover 蓋住幾 px（含間距）；沒蓋住或不適用時 ≤ 0。 */
const coveredBy = (target, cover) =>
  covers(cover, target)
    ? cover.getBoundingClientRect().bottom +
      CLEARANCE -
      target.getBoundingClientRect().top
    : 0;

/** @type {any} 程式自己開始、還沒停的平滑捲動；沒有就是 undefined。 */
let glide;
export const gliding = () => glide !== undefined;

const HELD = 30; // 連續幾個畫面都沒有移動，就算停了
const LONGEST = 300; // 再久也只等這麼多個畫面
const SCROLL_KEY = /^(Tab|PageUp|PageDown|Home|End|Arrow.*| )$/;

/** @param {boolean} [stopped] 自己停下來的，不是被人或下一次捲動打斷：做等它停的事。 */
function endGlide(stopped) {
  if (glide === undefined) return;
  const { hands, after } = glide;
  glide = undefined;
  hands.abort();
  anchoring(anchored);
  if (stopped) for (const run of after) run();
}

/** 目標現在的那一份：清單重畫後換了新的節點，用它的標記在同一頁裡找回來。 */
function aimed() {
  const { target, root, mark } = glide;
  if (!target.isConnected && mark)
    glide.target = root.querySelector(mark) ?? target;
  return glide.target;
}
/** 決定終點的幾個數字；目標不在畫面上了就是 undefined。 */
const layout = () => {
  const target = aimed();
  return target.offsetHeight
    ? [
        target.getBoundingClientRect().top + window.scrollY,
        target.offsetHeight,
        room(glide.cover, target),
        window.innerHeight,
        document.documentElement.scrollHeight
      ]
    : undefined;
};
function steer() {
  const end = document.documentElement.scrollHeight - window.innerHeight;
  const top = Math.max(0, Math.min(end, glide.aim(aimed())));
  Object.assign(glide, {
    top,
    at: layout() ?? [],
    last: window.scrollY,
    still: 0
  });
  window.scrollTo({ top, behavior: 'smooth' });
}
/** 途中內容變高變矮：從現在的位置重新捲去新的終點。 */
function followTarget() {
  const now = layout();
  if (now?.some((value, index) => !(Math.abs(value - glide.at[index]) <= 1)))
    steer();
  return now !== undefined;
}
/**
 * 每個畫面看一次：終點變了就換，停了就結束。不等 `scrollend`：較舊的 Safari 沒有，中途被取消時
 * 也不一定有；不看時鐘，畫面卡住的那段不會當成停了。
 */
function watch(mine) {
  if (glide !== mine) return;
  const { top, last, still, frames, at: before } = mine;
  const at = window.scrollY;
  Object.assign(mine, {
    last: at,
    still: at === last ? still + 1 : 0,
    frames: frames + 1
  });
  // 手指按住、已經停了：內容再變也不換終點。只是點一下、還在捲的照樣跟著。
  const here = (mine.touched && at === last) || followTarget();
  const turned = mine.at !== before;
  // 終點沒換卻往反方向走：別人捲的（瀏覽器的聚焦捲動、人拉捲軸），不跟他搶。頁面變短時被瀏覽器
  // 拉回來的不算，那時終點也換了。
  const away = !turned && Math.abs(at - top) > Math.abs(last - top) + 1;
  const short = here && !away && (turned || Math.abs(at - top) >= 1);
  if (short && mine.still < HELD && mine.frames < LONGEST)
    return void window.requestAnimationFrame(() => watch(mine));
  // 沒有人來搶卻停在半路（瀏覽器自己放掉了）：直接到位。手指按停的不算，畫面不在手指下移動。
  if (short && !mine.touched)
    window.scrollTo({ top: mine.top, behavior: 'instant' });
  endGlide(true);
}

/**
 * 捲到 `aim(target)` 算出來的位置。平滑捲動時，途中 target 或 cover 移動、變高變矮，都會重新算過；
 * 人自己動手捲（滾輪、觸控、鍵盤、捲軸）就立刻放手。
 * @param {any} target
 * @param {Element | null | undefined} cover
 * @param {(target: any) => number} aim
 * @param {ScrollBehavior} [behavior]
 */
export function glideTo(target, cover, aim, behavior = scrollBehavior()) {
  endGlide();
  if (behavior !== 'smooth')
    return window.scrollTo({ top: aim(target), behavior });
  const name = target
    .getAttributeNames()
    .find((key) => key.startsWith('data-') && target.getAttribute(key));
  const hands = new AbortController();
  const mine = (glide = {
    target,
    cover,
    aim,
    hands,
    root: target.closest('[data-workspace-panel]') ?? document,
    mark: name && `[${name}="${CSS.escape(target.getAttribute(name))}"]`,
    frames: 0,
    touched: false,
    after: []
  });
  const byHand = (event) => {
    if (event.type === 'touchstart') return void (mine.touched = true);
    if (event.type === 'keydown') {
      if (!SCROLL_KEY.test(event.key)) return;
      // 在欄位裡按方向鍵、空白鍵是在改內容，不是捲動。
      if (
        /^(Home|End|Arrow.*| )$/.test(event.key) &&
        event.target.matches('input, select, textarea')
      )
        return;
    }
    // 按在頁面本身：拉捲軸。
    if (
      event.type === 'pointerdown' &&
      event.target !== document.documentElement
    )
      return;
    endGlide();
  };
  for (const type of [
    'wheel',
    'touchstart',
    'touchmove',
    'keydown',
    'pointerdown'
  ])
    window.addEventListener(type, byHand, {
      capture: true,
      passive: true,
      signal: hands.signal
    });
  anchoring(false);
  steer();
  window.requestAnimationFrame(() => watch(mine));
}

/** 瞬間捲到整頁的某個位置：換了地方，先前的平滑捲動不再算數。 */
export function moveTo(top) {
  endGlide();
  window.scrollTo({ top, behavior: 'instant' });
}

/** 內容移動了 `top`：瞬間跟著捲。平滑捲動還沒停時不能這樣補，改成換終點。 */
export function moveBy(top) {
  // 手指已經按停的不換終點，和平常一樣跟著內容移動。
  const stopped = glide?.touched && glide.still > 0;
  if (gliding() && !stopped) followTarget();
  else if (top) window.scrollBy({ top, behavior: 'instant' });
  if (stopped) endGlide(true);
}

/**
 * target 該停在哪裡：和 `scrollIntoView` 一樣算，再讓開黏住的 cover。用算的，不先瞬間捲過去量：
 * 前一次平滑捲動還在跑的時候來回捲，Chromium 偶爾會連新的那一次也不動。
 * @param {'start' | 'center' | 'nearest'} block
 */
function restingPlace(target, block, cover) {
  const page = getComputedStyle(document.documentElement);
  const own = getComputedStyle(target);
  const from = px(page.scrollPaddingTop);
  const to = window.innerHeight - px(page.scrollPaddingBottom);
  const box = target.getBoundingClientRect();
  const top = box.top - px(own.scrollMarginTop);
  const bottom = box.bottom + px(own.scrollMarginBottom);
  const upper = top - from;
  const lower = bottom - to;
  let by = upper;
  if (block === 'center') by = (upper + lower) / 2;
  else if (block === 'nearest')
    // 兩邊都超出、或都看得到就不動；否則對齊比較近的那一邊。
    by =
      upper < 0 === lower > 0 || upper === 0
        ? 0
        : Math.abs(upper) < Math.abs(lower)
          ? upper
          : lower;
  const clear = room(cover, target);
  if (clear) by = Math.min(by, box.top - clear - CLEARANCE);
  return window.scrollY + by;
}

/**
 * 捲到 target，讓開 cover。平滑捲動先算出終點；瞬間到位的捲完再讓開。
 * @param {any} target
 * @param {'start' | 'center' | 'nearest'} [block]
 * @param {any} [cover]
 * @param {ScrollBehavior} [behavior]
 */
export function scrollToElement(
  target,
  block = 'start',
  cover,
  behavior = scrollBehavior()
) {
  // 藏著的目標量不到位置：不捲。
  if (!target?.offsetHeight) return;
  // 對話框裡捲的是對話框，不是整頁。
  if (behavior === 'smooth' && target.closest('dialog') === null)
    return glideTo(target, cover, (node) => restingPlace(node, block, cover));
  endGlide();
  target.scrollIntoView({ block, behavior: 'instant' });
  const overlap = coveredBy(target, cover);
  if (overlap > 0) window.scrollBy({ top: -overlap, behavior: 'instant' });
}

/** 剛好帶進畫面，已經看得到就不動；瞬間到位。 */
export const showNow = (target) =>
  scrollToElement(target, 'nearest', undefined, 'instant');

/** 等下一個畫面再量；平滑捲動還沒停就等它停：現在讓開會取消它，停的地方也還不知道。 */
const nextFrame = (run) =>
  window.requestAnimationFrame(() =>
    gliding() ? glide.after.push(run) : run()
  );

/**
 * 聚焦後讓開 cover。瀏覽器自己的聚焦捲動在 focusin 之後才發生，等下一個 frame 再量。
 * 目標上緣在視窗上方時不插手。
 */
export function clearCoverForFocus(target, cover) {
  nextFrame(() => {
    const overlap = coveredBy(target, cover);
    if (overlap > 0 && target.getBoundingClientRect().top >= 0)
      moveBy(-overlap);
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
  nextFrame(() => {
    const overlap =
      (target.closest('label') ?? target).getBoundingClientRect().bottom +
      CLEARANCE -
      dock.getBoundingClientRect().top;
    if (target.offsetHeight && dock.offsetHeight && overlap > 0)
      moveBy(overlap);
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

/** 兩個都要寫：Chromium 看 html，Safari 只看 body，只寫 html 的話 Safari 照樣補。 */
function anchoring(on) {
  for (const { style } of [document.documentElement, document.body])
    if (on) style.removeProperty('overflow-anchor');
    else style.setProperty('overflow-anchor', 'none');
}
let anchored = true;
/**
 * 這一頁平常要不要瀏覽器自己補捲動。
 * @param {boolean} own
 */
export function browserKeepsPlace(own) {
  anchored = own;
  anchoring(own);
}

let handBack = 0;
/**
 * 改內容時，讓 `topOf()` 量的那個地方留在畫面上原來的位置：移動多少就捲多少。瀏覽器自己也會補
 * （捲動錨定），Safari 晚一拍才補，兩邊各補一次就捲過頭，按下去那一刻才拉回來、那一下落空。
 * 所以這裡補的時候先請瀏覽器別補，兩個畫面之後還給它；改到一半出錯也會還。
 * @param {() => number} topOf
 * @param {() => void} change
 */
export function keepPlace(topOf, change) {
  anchoring(false);
  try {
    const was = topOf();
    change();
    moveBy(topOf() - was);
    // Safari 捲動時直接捨去小數：差超過半格就再捲 1px，連著改幾次才不會越差越多。
    const off = topOf() - was;
    if (!gliding() && Math.abs(off) > 0.5 && Math.abs(off) < 1)
      moveBy(Math.sign(off));
  } finally {
    cancelAnimationFrame(handBack);
    handBack = requestAnimationFrame(() => {
      handBack = requestAnimationFrame(() => {
        if (!gliding()) anchoring(anchored);
      });
    });
  }
}

/**
 * 捲出畫面上緣的東西（標題列、頂端的訊息）變高變矮時，正在看的地方留在原來的位置。`edge()`
 * 還看得到就不用補；人正在甩著捲時不插手，免得捲到一半停住。
 */
export function createScrollKeeper() {
  let at = 0;
  let run = 0;
  window.addEventListener(
    'scroll',
    () => {
      run = !gliding() && performance.now() - at < 50 ? run + 1 : 0;
      at = performance.now();
    },
    { passive: true }
  );
  return (edge, change) => {
    const flung = run > 2 && performance.now() - at < 50;
    if (gliding() || (edge() < 0 && !flung)) keepPlace(edge, change);
    else change();
  };
}
